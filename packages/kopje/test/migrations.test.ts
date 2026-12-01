import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STATUSES_ID_INDEX } from "../src/db/indexes";
import { MIGRATIONS } from "../src/db/migrations";
import { Db } from "../src/db/sql";
import { followAnswerActivity, PIN_LIMIT, recordOutbound } from "../src/domain/activities";
import { DISTRIBUTABLE_SQL, REACHES_FOLLOWERS_SQL, REQUIRES_MENTION_SQL } from "../src/domain/audience";
import { COLLECTION_REACH_INBOX_BYTES } from "../src/domain/collection-jobs";
import { CONVERSATIONS_BACKFILL } from "../src/domain/conversation-rows";
import { claimDeliveries, HELD_REJECTS_PER_ACCOUNT, heldFollowUriSql } from "../src/domain/deliveries";
import { HANDLE_REFRESH_REQUESTS } from "../src/domain/handle-refreshes";
import { instanceInfo } from "../src/domain/instance";
import {
  COLLECTION_JOBS,
  HANDSHAKE_REPLAYS,
  INBOUND_JOBS,
  JOB_TABLES,
  jobAttemptColumnsSql,
  jobAttemptIndexesSql,
  MAX_JOB_ATTEMPTS,
  REJECT_REPLAYS,
  SAFE_MS,
} from "../src/domain/job-attempts";
import { DETACHED_GRACE_MS } from "../src/domain/media";
import { MODERATION_LOG_KEEP } from "../src/domain/moderation-log";
import { runNotificationRequestJobs } from "../src/domain/notification-requests";
import { readOperation, sessionOperation, writeOperation } from "../src/domain/operation";
import { QUOTE_AUTHOR_FETCHES } from "../src/domain/quotes";
import { MAX_REMOTE_PINS } from "../src/domain/remote-collections";
import { storeRemoteStatus } from "../src/domain/remote-statuses";
import { NODE_ATTEMPTS, REPLY_READ_ENTRIES, WALK_PAGES, WALK_STATUSES } from "../src/domain/reply-walks";
import { actOnReport, fileRemoteReports, getAdminReport } from "../src/domain/reports";
import { canRetract, RETRACTION_TTL_MS } from "../src/domain/retractions";
import { heldFullSql } from "../src/domain/scheduled-statuses";
import { accountSearchText } from "../src/domain/search-text";
import { MAX_STATUS_MEDIA, MAX_TAG_LENGTH, TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { MAX_RAW_LENGTH } from "../src/domain/status-text";
import { emitTriggers, STORED_TRIGGERS } from "../src/domain/stored-triggers";
import { EDIT_LISTENED_SQL, JOURNAL_SPAN } from "../src/domain/stream-journal";
import { moderationRound, runModerationJobs } from "../src/domain/suspension";
import { normalizeOnce, normalizeTag } from "../src/domain/tag-name";
import { TREND_LANGUAGES } from "../src/domain/trend-languages";
import { parseRemoteStatus } from "../src/federation/remote-status";
import {
  EMOJI_EDGE_LIMIT,
  EMOJI_IMAGE_LIMIT,
  EMOJI_INPUT_TYPES,
  EMOJI_PREVIEW_LIMIT,
  EMOJI_SERVED_TYPES,
} from "../src/platform/emoji-image";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../src/platform/identity-bounds";
import type { StoreStub } from "../src/platform/store-client";
import { StoreUnavailableError, toStoreUnavailable } from "../src/platform/store-errors";
import {
  ACTIVITY_SETTING_BOUNDS,
  ACTIVITY_VALUE_MAX,
  ANNOUNCEMENT_TEXT_BYTES,
  APP_ID_BYTES,
  BLURHASH_BYTES,
  CONTACT_USERNAME_BYTES,
  DOCUMENT_REVISION_MAX,
  FEATURE_POLICY_MAX,
  EMOJI_CATEGORY_BYTES,
  VERIFIED_LINKS_BYTES,
  UNVERIFIED_LINKS_BYTES,
  FILTER_TEXT_UNITS_MAX,
  MAX_UNTRUSTED_COUNT,
  CARD_MAX_ATTEMPTS,
  CARD_OPTIONAL_URL_LIMIT,
  CARD_TEXTS,
  CARD_URL_LIMIT,
  CARD_DIMENSION_MAX,
  CARD_EMBED_SRC_BYTES,
  CARD_IMAGE_DESCRIPTION_JSON_BYTES,
  CARD_IMAGE_EDGE_MAX,
  LINK_DOMAIN_BYTES,
  MAX_TREND_LINKS,
  OEMBED_TEMPLATE_BYTES,
  REMOTE_FIELD_LINK_BYTES,
  REMOTE_FIELD_LINKS_BYTES,
  REMOTE_LINK_BACK_BYTES,
  REMOTE_VERIFIED_SHOWN,
  EMOJI_CATEGORY_LENGTH,
  INSTANCE_SETTING_BOUNDS,
  INSTANCE_SETTING_NAMES,
  type InstanceSettingName,
  LOCAL_EMOJI_SHORTCODE,
  MAX_ANNOUNCEMENTS,
  MAX_ENABLED_EMOJIS,
  MAX_LIVE_ANNOUNCEMENTS,
  MAX_REACTION_NAMES,
  MAX_TREND_REVIEWS,
  MAX_TREND_STATUSES,
  MAX_TREND_TAGS,
  REACTION_NAME_BYTES,
  storedInstanceSetting,
  storedApplicationId,
  storedSetting,
  TREND_ALLOWED_ROWS,
  TREND_REVIEW_POOL,
  TREND_SCORE_MAX,
  TREND_SETTING_BOUNDS,
  TREND_STATUSES_PER_AUTHOR,
  trendTagNameCheckSql,
  storedWarningStatusIds,
  WARNING_STATUS_IDS,
  WARNING_STATUS_IDS_BYTES,
  WARNING_TEXT_BYTES,
  REMOTE_MEDIA_HOSTS,
  INVITATION_EMAIL_BYTES,
  LOCAL_USERNAME_BYTES,
  MAX_ACCOUNT_INVITATIONS,
  storedInvitationEmail,
  ANNUAL_REPORT_ARCHETYPES,
  annualReportsMigrationSql,
  WRAPSTODON_SETTING_BOUNDS,
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MEDIA_DESCRIPTION_BYTES,
  mediaDescriptionBytesMigrationSql,
  mediaDescriptionSql,
  cardAttributionMigrationSql,
  collectionsMigrationSql,
  PROFILE_DESCRIPTION_BYTES,
  PROFILE_DESCRIPTION_LIMIT,
  POLL_REVISION_COLUMNS,
  POLL_REVISION_MAX,
  pollRefreshMigrationSql,
  deliveryHostSql,
  drainCursorSql,
  LANE_BYTES,
  laneHostSql,
} from "../src/platform/stored-bounds";
import { NOW } from "./app-helpers";
import { ACCOUNT_EMOJIS_FULL, accountAtCap, padded, STATUS_EMOJIS_FULL, statusAtCap } from "./emoji-fixtures";
import {
  BUILD,
  freshStore as newStore,
  migratedStore,
  rejectionOf,
  tableNames,
  testKernel as kernel,
  upgradeAll,
} from "./helpers";
import { BREAK_WITNESSES } from "./migration-fixtures";
import { TEMPLATE_FIXTURES } from "./oembed-template-fixtures";
import { explainPlan, watchedCursor } from "./read-helpers";
import { byText } from "./sort";
import {
  blurhashOf,
  BOUNDED,
  COLUMNS_0048,
  columnsSql,
  inserter,
  JSON_BOUNDED,
  movedCountSql,
  seedBounded,
  storedSql,
  TABLES,
  textSql,
  valuesOf,
} from "./stored-bounds-fixtures";
import { deriveTagKeyTables, seconds } from "./tag-key-tables";

// The shipped migrations, in order; test-only files are named after them (9999_*).
const NAMES = MIGRATIONS.map((m) => m.name);

// A Store this file's tests create, its pending upgrade alarm cleared after the test. A kernel that finds the schema
// pending schedules the alarm (StoreKernel's state), so most of these Stores, brought to a partial schema by a test
// kernel, would each be upgraded through every later migration once the tests stop holding the isolate: about 600
// upgrades in a row on the isolate the worker's suites share (vitest.config.ts), stalling the setup's measure and
// audit after the last test (test/sql-depth-setup.ts) for half a minute, longer on a slower host.
const created: StoreStub[] = [];
function freshStore(): StoreStub {
  const store = newStore();
  created.push(store);
  return store;
}
afterEach(async () => {
  for (const store of created.splice(0)) {
    await runInDurableObject(store, (_instance, state) => state.storage.deleteAlarm());
  }
});

// `text` as a BLOB of its UTF-8 bytes.
const blob = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

// A generated migration: a header of comment lines, a blank line, then exactly the generator's output.
function expectGenerated(at: number, generated: string): void {
  const sql = MIGRATIONS[at]?.sql ?? "";
  const end = sql.indexOf("\n\n");
  expect(
    sql
      .slice(0, end)
      .split("\n")
      .every((line) => line.startsWith("--")),
  ).toBe(true);
  expect(sql.slice(end + 2)).toBe(generated);
}
const LATEST = NAMES.at(-1);

const SCHEMA_TABLES = [
  "account_invitations",
  "account_notes",
  "account_pins",
  "account_warnings",
  "accounts",
  "admin_actions",
  "announcement_dismissals",
  "announcement_reactions",
  "announcements",
  "blocks",
  "bookmarks",
  "card_images",
  "card_oembed_endpoints",
  "collection_syncs",
  "conversation_mutes",
  "conversation_statuses",
  "conversations",
  "custom_emojis",
  "deliveries",
  "domain_block_cleanups",
  "domain_blocks",
  "favourite_likes",
  "favourites",
  "fedify_kv",
  "follow_recommendation_mutes",
  "follows",
  "inbound_jobs",
  "inbound_retractions",
  "inbound_spool",
  "instance_domain_blocks",
  "instance_settings",
  "list_accounts",
  "lists",
  "local_accounts",
  "markers",
  "media_attachments",
  "moderation_jobs",
  "moderation_reach",
  "mutes",
  "notification_clears",
  "notification_dismissals",
  "notification_permissions",
  "notification_policies",
  "notification_request_jobs",
  "notification_requests",
  "notifications",
  "oauth_clients",
  "oauth_tokens",
  "outbound_activities",
  "outbound_receipts",
  "outbound_targets",
  "push_deliveries",
  "push_subscriptions",
  "quote_revocations",
  "quotes",
  "reject_replays",
  "remote_field_links",
  "remote_keys",
  "remote_media",
  "remote_media_objects",
  "remote_media_usage",
  "remote_moderation_jobs",
  "reports",
  "retraction_reach",
  "retraction_stagings",
  "scheduled_statuses",
  "status_cards",
  "status_edits",
  "status_mentions",
  "status_pins",
  "status_tags",
  "statuses",
  "stream_cursor",
  "stream_delete_viewers",
  "stream_events",
  "stream_subscriptions",
];

const countSettings = readOperation<void, number>(
  (db) => db.first<{ n: number }>("SELECT count(*) AS n FROM instance_settings")?.n ?? 0,
);
const putSetting = writeOperation<string, void>((db, name) => {
  db.run("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, "x");
});

const putSession = sessionOperation<string, void>((db, name) => {
  db.run("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, "x");
});

function bookkeeping(sql: SqlStorage) {
  return sql
    .exec<{ name: string; applied_at: number }>("SELECT name, applied_at FROM kopje_migrations ORDER BY name")
    .toArray();
}

// The triggers of the schema written by hand, by the reason none repeats a predicate a writer shares: each holds a
// structure, a derived value or a cap whose constants its migration's tests compare.
const HAND_WRITTEN_TRIGGERS: readonly { reason: string; names: readonly string[] }[] = [
  {
    reason: "0000: a local account keeps no domain and its statuses no raw document (structure)",
    names: [
      "local_accounts_local_insert",
      "local_accounts_local_update",
      "accounts_local_keeps_domain",
      "statuses_local_no_raw_insert",
      "statuses_local_no_raw_update",
      "accounts_local_no_status_raw",
    ],
  },
  {
    reason: "0007, 0014: an ended follow removes its list membership and endorsement (cascade)",
    names: ["list_members_follow_ended", "account_pins_follow_ended"],
  },
  {
    reason: "0009, 0021, 0074: a status's thread and its author's last status (derived values)",
    names: [
      "statuses_thread",
      "statuses_last_status_stored",
      "statuses_last_status_removed",
      "statuses_last_status_changed",
    ],
  },
  {
    reason: "0033, 0038, 0091: a quoted status's count, revoked authorizations and withdrawn quotes (derived values)",
    names: [
      "quotes_count_inserted",
      "quotes_count_changed",
      "quotes_count_deleted",
      "quotes_authorization_retired",
      "quotes_authorization_deleted",
      "quotes_withdrawn_status_changed",
      "quotes_withdrawn_inserted",
      "quotes_withdrawn_changed",
    ],
  },
  {
    reason: "0052, 0055, 0056: caps and immutable rows of likes, emoji and announcements (constants compared there)",
    names: [
      "favourite_likes_cap",
      "custom_emojis_image_insert",
      "custom_emojis_enabled_insert",
      "custom_emojis_enabled_update",
      "custom_emojis_immutable",
      "announcements_cap",
      "announcements_live_insert",
      "announcements_live_update",
      "announcements_immutable",
      "announcement_reactions_names",
      "announcement_reactions_emoji",
      "announcement_reactions_immutable",
    ],
  },
  {
    reason: "0056: the stream journal (events written for subscribed streams)",
    names: [
      "stream_notification_inserted",
      "stream_status_inserted",
      "stream_status_edited",
      "stream_conversation_changed",
    ],
  },
  {
    reason: "0057: the trend caps, a trend status's author, and the trends settings (constants compared there)",
    names: [
      "trend_tags_cap",
      "trend_statuses_cap",
      "trend_statuses_per_author",
      "trend_statuses_author_insert",
      "trend_statuses_author_update",
      "tag_trend_reviews_cap",
      "status_trend_reviews_cap",
      "account_trend_reviews_cap",
      "instance_settings_trends_insert",
      "instance_settings_trends_update",
    ],
  },
  {
    reason:
      "0085, 0088, 0090, 0092: retraction stagings, handshake and reject replays, conversation sequence (lifecycle)",
    names: [
      "outbound_activities_staging_ended",
      "handshake_replays_generation",
      "conversation_statuses_removed",
      "reject_replays_follow_stored",
      "reject_replays_guard_insert",
      "reject_replays_guard_update",
    ],
  },
  {
    reason: "0100: the stream journal's row for a quote's state change (the listener condition of stream-journal.ts)",
    names: ["stream_quote_state"],
  },
  {
    reason: "0118: a local member's accepted row in a remote collection ends only with evidence (structure)",
    names: ["collection_items_grant_guard", "collections_grant_guard"],
  },
];

// What differs between the triggers of `sql`'s schema and the registry: a trigger whose text (SQLite keeps it
// verbatim, without the trailing `;`) is not what `emit` gives for its name, one neither registered nor written by
// hand, and a registered or hand-written name the schema lacks.
function triggerMismatches(sql: SqlStorage, emit: (name: string) => string | undefined): string[] {
  const rows = sql
    .exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .toArray();
  const hand = new Set(HAND_WRITTEN_TRIGGERS.flatMap((group) => group.names));
  const problems: string[] = [];
  for (const { name, sql: text } of rows) {
    const emitted = emit(name);
    if (emitted !== undefined) {
      if (`${text};\n` !== emitted) {
        problems.push(`${name}: differs from the registry`);
      }
      if (hand.has(name)) {
        problems.push(`${name}: registered and listed as hand-written`);
      }
    } else if (!hand.has(name)) {
      problems.push(`${name}: neither registered nor listed as hand-written`);
    }
  }
  const names = new Set(rows.map((row) => row.name));
  for (const name of [...STORED_TRIGGERS.keys(), ...hand]) {
    if (!names.has(name)) {
      problems.push(`${name}: not in the schema`);
    }
  }
  return problems;
}

const emitRegistered = (name: string) => (STORED_TRIGGERS.has(name) ? emitTriggers([name]) : undefined);

describe("the triggers in force", () => {
  it("are each the registry's text or listed as hand-written, and the registry names only triggers in force", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      expect(triggerMismatches(sql, emitRegistered)).toEqual([]);
      expect(STORED_TRIGGERS.size).toBe(109);
      expect(sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'trigger'").toArray()).toHaveLength(
        109 + HAND_WRITTEN_TRIGGERS.flatMap((group) => group.names).length,
      );
    });
  });

  it("reports a changed text, an unlisted trigger and a registered one the schema lacks", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const changed = (name: string) =>
        name === "status_cards_bounds_update"
          ? emitRegistered(name)?.replace("<> 'text'", "<> 'blob'")
          : emitRegistered(name);
      expect(triggerMismatches(sql, changed)).toEqual(["status_cards_bounds_update: differs from the registry"]);
      sql.exec("CREATE TRIGGER statuses_unlisted BEFORE DELETE ON statuses BEGIN SELECT 1; END");
      sql.exec("DROP TRIGGER trend_links_cap");
      expect(triggerMismatches(sql, emitRegistered)).toEqual([
        "statuses_unlisted: neither registered nor listed as hand-written",
        "trend_links_cap: not in the schema",
      ]);
    });
  });

  it("emits a migration's statements in order, a blank line between them", () => {
    expect(emitTriggers(["trend_links_cap", "account_invitations_immutable"])).toBe(
      `${STORED_TRIGGERS.get("trend_links_cap")}\n\n${STORED_TRIGGERS.get("account_invitations_immutable")}\n`,
    );
    expect(() => emitTriggers(["statuses_thread"])).toThrow(/not registered/);
  });
});

// The tables of a migrated Store that declare a reference: one check step each when the upgrade checks them.
async function referencingTables(): Promise<number> {
  return runInDurableObject(
    await migratedStore(),
    (_instance, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM sqlite_schema AS s WHERE s.type = 'table' AND s.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' " +
            "AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(s.name))",
        )
        .one().n,
  );
}

// The time a chain of real alarm deliveries may take: each step is one delivery, which took about 8 ms on CI (a fresh
// Store's ~200 steps outlast vi.waitFor's default second there), so each step is allowed STEP_DELIVERY_MS.
const STEP_DELIVERY_MS = 50;

describe("Store migration runner", () => {
  it("applies the schema on a fresh Store through the alarm, never on construction", async () => {
    // At most the bookmark, every file, every table's check and the finish.
    const steps = 2 + NAMES.length + (await referencingTables());
    const store = freshStore();

    const before = await store.health(BUILD);
    expect(before.schema).toMatchObject({ status: "pending", pending: NAMES, applied: [] });
    expect(before.readonly).toBe(true);

    // Detecting the pending file scheduled an immediate alarm; nothing else upgrades the schema. Each step schedules
    // the next, and the last deletes the alarm.
    await vi.waitFor(
      async () => expect(await store.health(BUILD)).toMatchObject({ schema: { status: "current" }, upgrading: false }),
      { timeout: steps * STEP_DELIVERY_MS, interval: 50 },
    );
    expect(await runDurableObjectAlarm(store)).toBe(false);

    const after = await store.health(BUILD);
    expect(after.schema).toMatchObject({ status: "current", applied: NAMES });
    expect(after.readonly).toBe(false);
    expect(after.lastBookmark).toEqual(expect.any(String));
    expect(after.databaseSize).toBeGreaterThan(0);
    expect(await store.setupState(BUILD)).toEqual({ complete: false });
    await runInDurableObject(store, (_instance, state) => {
      expect(tableNames(state.storage.sql)).toEqual(expect.arrayContaining([...SCHEMA_TABLES, "kopje_migrations"]));
    });
    // Above the default: the wait for the steps is sized by their count.
  }, 60_000);

  it("0001 adds mute expiry and domain block cleanups to a Store with data, keeping every mute indefinite", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 1)))).toMatchObject({ ok: true, applied: [NAMES[0]] });
      const sql = state.storage.sql;
      const [local, remote] = ["100000000000000001", "100000000000000002"];
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?, 'https://kopje.test/ap/users/alice', 'alice', NULL), (?, 'https://remote.test/users/bob', 'bob', 'remote.test')`,
        local,
        remote,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        local,
      );
      sql.exec(
        "INSERT INTO mutes (account_id, target_account_id, hide_notifications, created_at) VALUES (?, ?, 0, '2026-01-01T00:00:00.000Z')",
        local,
        remote,
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 2)))).toMatchObject({
        ok: true,
        applied: [NAMES[1]],
      });
      expect(
        sql.exec("SELECT account_id, target_account_id, hide_notifications, expires_at FROM mutes").toArray(),
      ).toEqual([{ account_id: local, target_account_id: remote, hide_notifications: 0, expires_at: null }]);
      expect(
        sql.exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'mutes_expires'").toArray(),
      ).toEqual([{ sql: expect.stringContaining("WHERE expires_at IS NOT NULL") }]);
      expect(tableNames(sql)).toContain("domain_block_cleanups");
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("treats a re-run as a no-op", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true, applied: NAMES });
      const recorded = bookkeeping(state.storage.sql);

      expect(await upgradeAll(kernel(state, MIGRATIONS))).toEqual({
        ok: true,
        done: true,
        bookmark: null,
        applied: [],
      });
      expect(bookkeeping(state.storage.sql)).toEqual(recorded);
    });
  });

  it("upgrades a Store at 0001_blocks_and_mutes with 0002_web_push, keeping its subscriptions", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 2)))).toMatchObject({
        applied: NAMES.slice(0, 2),
      });
      sql.exec(`
				INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('c', 's', 'n', 'urn:x', 'push');
				INSERT INTO oauth_tokens (token_hash, kind, client_id, scopes) VALUES ('h', 'access', 'c', 'push');
				INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth) VALUES ('h', 'https://p.example/', 'k', 'a');
			`);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 3)))).toMatchObject({ ok: true, applied: [NAMES[2]] });
      expect(sql.exec("SELECT standard, token_sealed FROM push_subscriptions").toArray()).toEqual([
        { standard: 0, token_sealed: "" },
      ]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store at 0002_web_push with 0003_domain_block_form: trailing dots go, and a duplicate merges", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 3)))).toMatchObject({ ok: true });
      const [alice, bob] = ["100000000000000001", "100000000000000002"];
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?, 'https://kopje.test/ap/users/alice', 'alice', NULL), (?, 'https://kopje.test/ap/users/bob', 'bob', NULL)`,
        alice,
        bob,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES
					(?, 'a@example.com', X'00', X'00', 'k'), (?, 'b@example.com', X'00', X'00', 'k')`,
        alice,
        bob,
      );
      // A converted dotted block with a cleanup, and the same domain blocked again through the API; two dotted
      // spellings of one domain; a dotted block alone; one already in form; another account's dotted block.
      sql.exec(
        `INSERT INTO domain_blocks (id, account_id, domain) VALUES
					(1, ?1, 'pair.example.'), (2, ?1, 'pair.example'), (3, ?1, 'dotted.example.'), (4, ?1, 'plain.example'),
					(5, ?2, 'pair.example.'), (6, ?1, 'twin.example..'), (7, ?1, 'twin.example.')`,
        alice,
        bob,
      );
      sql.exec("INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at) VALUES (1, 7, 1)");

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 4)))).toMatchObject({ ok: true, applied: [NAMES[3]] });
      expect(sql.exec("SELECT id, account_id, domain FROM domain_blocks ORDER BY id").toArray()).toEqual([
        { id: 2, account_id: alice, domain: "pair.example" },
        { id: 3, account_id: alice, domain: "dotted.example" },
        { id: 4, account_id: alice, domain: "plain.example" },
        { id: 5, account_id: bob, domain: "pair.example" },
        { id: 6, account_id: alice, domain: "twin.example" },
      ]);
      // The merged row's cleanup now belongs to the block that stays.
      expect(sql.exec("SELECT domain_block_id, bound FROM domain_block_cleanups").toArray()).toEqual([
        { domain_block_id: 2, bound: 7 },
      ]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0003_domain_block_form reads each block in form once, however many an account holds (RES-7)", async () => {
    const migration = MIGRATIONS.find((m) => m.name === "0003_domain_block_form")!;
    const statements = migration.sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (normal: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, 3)));
        const alice = "100000000000000001";
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
          alice,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
          alice,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
					INSERT INTO domain_blocks (account_id, domain) SELECT ?1, 'd' || i || '.example' FROM n`,
          alice,
          normal,
        );
        sql.exec(
          "INSERT INTO domain_blocks (account_id, domain) VALUES (?1, 'd1.example.'), (?1, 'new.example.'), (?1, 'new.example..')",
          alice,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM domain_blocks WHERE domain LIKE '%.'").one()).toEqual({ n: 0 });
        expect(sql.exec("SELECT count(*) AS n FROM domain_blocks").one()).toEqual({ n: normal + 1 });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // One pass over the table per statement that looks for dotted rows; nothing per pair of rows.
    expect(large - small).toBeLessThanOrEqual(2 * (10_000 - 1000));
  }, 60_000);

  it("upgrades a Store at 0003_domain_block_form with 0004_status_tags_public: hashtags of public statuses are marked", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 4)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      const visibilities = ["public", "unlisted", "private", "direct", "limited"];
      visibilities.forEach((visibility, i) => {
        const id = String(200000000000000001n + BigInt(i));
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')",
          id,
          `https://kopje.test/ap/o/${i}`,
          alice,
          visibility,
        );
        sql.exec("INSERT INTO status_tags (status_id, name) VALUES (?, 'cats'), (?, 'dogs')", id, id);
      });

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 5)))).toMatchObject({ ok: true, applied: [NAMES[4]] });
      expect(
        sql
          .exec(
            `SELECT s.visibility, t.name, t.public FROM status_tags t JOIN statuses s ON s.id = t.status_id
						ORDER BY t.status_id, t.name`,
          )
          .toArray(),
      ).toEqual(
        visibilities.flatMap((visibility) =>
          ["cats", "dogs"].map((name) => ({ visibility, name, public: visibility === "public" ? 1 : 0 })),
        ),
      );
      expect(
        sql.exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'status_tags_public'").toArray(),
      ).toEqual([{ sql: expect.stringContaining("WHERE public = 1") }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0004_status_tags_public reads each hashtag row a bounded number of times, however many there are", async () => {
    const migration = MIGRATIONS.find((m) => m.name === "0004_status_tags_public")!;
    const statements = migration.sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, 4)));
        const alice = "100000000000000001";
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
          alice,
        );
        // Every other status public, each with two hashtags.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, ?1,
						CASE i % 2 WHEN 0 THEN 'public' ELSE 'private' END, '2026-01-01T00:00:00.000Z' FROM n`,
          alice,
          count,
        );
        sql.exec(
          "INSERT INTO status_tags (status_id, name) SELECT id, 'cats' FROM statuses UNION ALL SELECT id, 'dogs' FROM statuses",
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM status_tags WHERE public = 1").one()).toEqual({ n: count });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // A few reads per hashtag row added (the backfill's pass with its status lookup, the index build's pass), nothing
    // per pair of rows.
    const added = 2 * (10_000 - 1000);
    expect(large - small).toBeLessThanOrEqual(5 * added);
  }, 60_000);

  it("upgrades a Store at 0004_status_tags_public with 0005_hide_collections: every account keeps its network shown", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 5)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 6)))).toMatchObject({ ok: true, applied: [NAMES[5]] });
      expect(sql.exec("SELECT account_id, hide_collections FROM local_accounts").toArray()).toEqual([
        { account_id: alice, hide_collections: 0 },
      ]);
      expect(() => sql.exec("UPDATE local_accounts SET hide_collections = 2")).toThrow(/CHECK constraint failed/);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store at 0005_hide_collections with 0006_account_deletion: an account whose purge runs is marked", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 6)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      // bob's purge runs, carol's finished (her row is gone) and dan has none.
      for (const [i, name] of ["bob", "dan"].entries()) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, ?)",
          String(100000000000000002n + BigInt(i)),
          `https://remote.example/users/${name}`,
          name,
          "remote.example",
        );
      }
      const started = Date.parse("2026-10-14T12:34:56.789Z");
      sql.exec(
        `INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('purge', ?1, ?1, ?2)`,
        "https://remote.example/users/bob",
        started,
      );
      sql.exec(
        `INSERT INTO inbound_jobs (kind, key, actor_uri, done_at, expires_at, created_at) VALUES ('purge', ?1, ?1, ?2, ?3, ?2)`,
        "https://remote.example/users/carol",
        started,
        started + 1,
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 7)))).toMatchObject({ ok: true, applied: [NAMES[6]] });
      expect(sql.exec("SELECT username, deleted_at FROM accounts ORDER BY id").toArray()).toEqual([
        { username: "alice", deleted_at: null },
        { username: "bob", deleted_at: "2026-10-14T12:34:56.789Z" },
        { username: "dan", deleted_at: null },
      ]);
      // A local account is never marked.
      expect(() => sql.exec("UPDATE accounts SET deleted_at = '2026-10-15T00:00:00.000Z' WHERE id = ?", alice)).toThrow(
        /CHECK constraint failed/,
      );
      expect(
        sql.exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'accounts_deleted'").toArray(),
      ).toEqual([{ sql: expect.stringContaining("WHERE deleted_at IS NOT NULL") }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0006_account_deletion reads each account a bounded number of times, however many there are", async () => {
    const migration = MIGRATIONS.find((m) => m.name === "0006_account_deletion")!;
    const statements = migration.sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, 6)));
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain)
					SELECT CAST(100000000000000000 + i AS TEXT), 'https://remote.example/users/u' || i, 'u' || i, 'remote.example'
					FROM n`,
          count,
        );
        // Ten running purges, whatever the number of accounts.
        sql.exec(
          `INSERT INTO inbound_jobs (kind, key, actor_uri, created_at)
					SELECT 'purge', uri, uri, 1 FROM accounts ORDER BY id LIMIT 10`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM accounts WHERE deleted_at IS NOT NULL").one()).toEqual({ n: 10 });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // A few reads per account added (the CHECK's pass over the table, the index build's pass), none per pair.
    const added = 10_000 - 1000;
    expect(large - small).toBeLessThanOrEqual(5 * added);
  }, 60_000);

  it("upgrades a Store at 0006_account_deletion with 0007_list_members: members nobody follows go, and leave with the follow", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 7)))).toMatchObject({ ok: true });
      const id = (n: number) => String(100000000000000000n + BigInt(n));
      for (const n of [1, 2]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id(n),
          `https://kopje.test/ap/users/u${n}`,
          `u${n}`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id(n),
          `u${n}@example.com`,
        );
      }
      for (const n of [3, 4, 5, 6]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, 'remote.example')",
          id(n),
          `https://remote.example/users/r${n}`,
          `r${n}`,
        );
      }
      // u1 follows r3 and has asked r4; u2 follows r5. r6 is followed by nobody.
      sql.exec(
        `INSERT INTO follows (account_id, target_account_id, state) VALUES
					(?1, ?3, 'accepted'), (?1, ?4, 'pending'), (?2, ?5, 'accepted')`,
        id(1),
        id(2),
        id(3),
        id(4),
        id(5),
      );
      sql.exec(
        "INSERT INTO lists (id, account_id, title) VALUES ('800000000000000001', ?, 'a'), ('800000000000000002', ?, 'b')",
        id(1),
        id(2),
      );
      for (const [list, members] of [
        ["800000000000000001", [1, 3, 4, 5, 6]],
        ["800000000000000002", [3, 5]],
      ] as const) {
        for (const n of members) {
          sql.exec("INSERT INTO list_accounts (list_id, account_id) VALUES (?, ?)", list, id(n));
        }
      }

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 8)))).toMatchObject({ ok: true, applied: [NAMES[7]] });
      const members = () =>
        sql.exec("SELECT list_id, account_id FROM list_accounts ORDER BY list_id, account_id").toArray();
      expect(members()).toEqual([
        { list_id: "800000000000000001", account_id: id(1) },
        { list_id: "800000000000000001", account_id: id(3) },
        { list_id: "800000000000000001", account_id: id(4) },
        { list_id: "800000000000000002", account_id: id(5) },
      ]);
      // A follow's end takes its account out of the follower's lists only; an accepted request keeps it.
      sql.exec("UPDATE follows SET state = 'accepted' WHERE target_account_id = ?", id(4));
      sql.exec("DELETE FROM follows WHERE account_id = ? AND target_account_id = ?", id(1), id(3));
      sql.exec("DELETE FROM follows WHERE account_id = ? AND target_account_id = ?", id(2), id(5));
      expect(members()).toEqual([
        { list_id: "800000000000000001", account_id: id(1) },
        { list_id: "800000000000000001", account_id: id(4) },
      ]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0007_list_members reads each member a bounded number of times, however many there are", async () => {
    const migration = MIGRATIONS.find((m) => m.name === "0007_list_members")!;
    const cleanup = migration.sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split("CREATE TRIGGER")[0]!
      .split(";")
      .filter((statement) => statement.trim() !== "");
    expect(cleanup).toHaveLength(1);
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, 7)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000000', 'https://kopje.test/ap/users/o', 'o')",
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000000', 'o@example.com', X'00', X'00', 'k')",
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain)
					SELECT CAST(100000000000000000 + i AS TEXT), 'https://remote.example/users/u' || i, 'u' || i, 'remote.example'
					FROM n`,
          count,
        );
        // The owner follows every other account; every account is in one of five lists.
        sql.exec(
          `INSERT INTO follows (account_id, target_account_id, state)
					SELECT '100000000000000000', id, 'accepted' FROM accounts WHERE domain IS NOT NULL AND id % 2 = 0`,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5)
					INSERT INTO lists (id, account_id, title) SELECT CAST(800000000000000000 + i AS TEXT), '100000000000000000', 'l' FROM n`,
        );
        sql.exec(
          `INSERT INTO list_accounts (list_id, account_id)
					SELECT CAST(800000000000000001 + id % 5 AS TEXT), id FROM accounts WHERE domain IS NOT NULL`,
        );
        const cursor = sql.exec(cleanup[0]!);
        cursor.toArray();
        expect(sql.exec("SELECT count(*) AS n FROM list_accounts").one()).toEqual({ n: count / 2 });
        return cursor.rowsRead;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // A few reads per member added (the row, its list, its follow), none per pair.
    expect(large - small).toBeLessThanOrEqual(5 * (10_000 - 1000));
  }, 60_000);

  it("upgrades a Store at 0007_list_members with 0008_status_mentions_requires_mention: mentions in direct and limited statuses are marked", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 8)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const bob = "100000000000000002";
      for (const [id, name] of [
        [alice, "alice"],
        [bob, "bob"],
      ]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, NULL)",
          id,
          `https://kopje.test/ap/users/${name}`,
          name,
        );
      }
      const visibilities = ["public", "unlisted", "private", "direct", "limited"];
      visibilities.forEach((visibility, i) => {
        const id = String(200000000000000001n + BigInt(i));
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')",
          id,
          `https://kopje.test/ap/o/${i}`,
          alice,
          visibility,
        );
        sql.exec("INSERT INTO status_mentions (status_id, account_id, silent) VALUES (?, ?, ?)", id, bob, i % 2);
      });

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, 9)))).toMatchObject({ ok: true, applied: [NAMES[8]] });
      expect(
        sql
          .exec(
            `SELECT s.visibility, m.silent, m.requires_mention, m.author_id FROM status_mentions m
						JOIN statuses s ON s.id = m.status_id ORDER BY m.status_id`,
          )
          .toArray(),
      ).toEqual(
        visibilities.map((visibility, i) => ({
          visibility,
          silent: i % 2,
          requires_mention: visibility === "direct" || visibility === "limited" ? 1 : 0,
          author_id: alice,
        })),
      );
      expect(
        sql
          .exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'status_mentions_requires_mention'")
          .toArray(),
      ).toEqual([{ sql: expect.stringMatching(/\(account_id, author_id, status_id\)\s+WHERE requires_mention = 1/) }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0008_status_mentions_requires_mention marks the visibilities the policy names", () => {
    const migration = MIGRATIONS.find((m) => m.name === "0008_status_mentions_requires_mention")!;
    expect(migration.sql).toContain(`IN ${REQUIRES_MENTION_SQL}`);
  });

  it("0008_status_mentions_requires_mention reads each mention row a bounded number of times, however many there are", async () => {
    const migration = MIGRATIONS.find((m) => m.name === "0008_status_mentions_requires_mention")!;
    const statements = migration.sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, 8)));
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL),
					('100000000000000002', 'https://kopje.test/ap/users/bob', 'bob', NULL),
					('100000000000000003', 'https://kopje.test/ap/users/carol', 'carol', NULL)`,
        );
        // Every other status direct, each mentioning two accounts.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, '100000000000000001',
						CASE i % 2 WHEN 0 THEN 'direct' ELSE 'public' END, '2026-01-01T00:00:00.000Z' FROM n`,
          count,
        );
        sql.exec(
          `INSERT INTO status_mentions (status_id, account_id)
					SELECT id, '100000000000000002' FROM statuses UNION ALL SELECT id, '100000000000000003' FROM statuses`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(
          sql
            .exec(
              "SELECT count(*) AS n FROM status_mentions WHERE requires_mention = 1 AND author_id = '100000000000000001'",
            )
            .one(),
        ).toEqual({ n: count });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // A few reads per mention row added (the backfill's pass with its status lookup, the index build's pass), nothing
    // per pair of rows.
    const added = 2 * (10_000 - 1000);
    expect(large - small).toBeLessThanOrEqual(5 * added);
  }, 60_000);

  it("upgrades a Store with 0012_filters: filters go with their account, rules with their filter, statuses with theirs", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      const at = NAMES.indexOf("0012_filters");
      expect(at).toBeGreaterThan(0);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      expect(tableNames(sql)).not.toContain("filters");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0012_filters"],
      });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'alice@example.com', x'00', x'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES ('200000000000000001', 'https://kopje.test/ap/o/1', ?, 'public', '2026-01-01T00:00:00.000Z')",
        alice,
      );
      sql.exec(
        `INSERT INTO filters (id, account_id, title, context) VALUES ('300000000000000001', ?, 'f', '["home"]'),
					('300000000000000002', ?, 'g', '["public"]')`,
        alice,
        alice,
      );
      sql.exec(
        "INSERT INTO filter_keywords (id, filter_id, keyword) VALUES ('400000000000000001', '300000000000000001', 'k')",
      );
      sql.exec(
        `INSERT INTO filter_statuses (id, filter_id, status_id) VALUES
					('500000000000000001', '300000000000000001', '200000000000000001'),
					('500000000000000002', '300000000000000002', '200000000000000001')`,
      );
      expect(() =>
        sql.exec(
          "INSERT INTO filters (id, account_id, title, context, action) VALUES ('300000000000000003', ?, 'h', '[]', 'delete')",
          alice,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        sql.exec(
          "INSERT INTO filters (id, account_id, title, context) VALUES ('300000000000000003', ?, 'h', 'home')",
          alice,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        sql.exec(
          "INSERT INTO filter_statuses (id, filter_id, status_id) VALUES ('500000000000000003', '300000000000000001', '200000000000000001')",
        ),
      ).toThrow(/UNIQUE/);

      sql.exec("DELETE FROM filters WHERE id = '300000000000000001'");
      expect(sql.exec("SELECT id FROM filter_keywords").toArray()).toEqual([]);
      expect(sql.exec("SELECT id FROM filter_statuses").toArray()).toEqual([{ id: "500000000000000002" }]);
      sql.exec("DELETE FROM statuses WHERE id = '200000000000000001'");
      expect(sql.exec("SELECT id FROM filter_statuses").toArray()).toEqual([]);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      expect(sql.exec("SELECT id FROM filters").toArray()).toEqual([]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
  // Found by name, so the tests hold whatever migrations come before it.
  const CONVERSATIONS = NAMES.indexOf("0009_conversations");

  it("0009_conversations runs the backfill the cutover runs", () => {
    expect(MIGRATIONS[CONVERSATIONS]?.sql).toContain(CONVERSATIONS_BACKFILL);
  });

  it("upgrades a Store with 0009_conversations: the direct statuses stored make their conversations", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS)))).toMatchObject({ ok: true });
      const id = (n: number) => String(100000000000000000n + BigInt(n));
      const statusId = (n: number) => String(200000000000000000n + BigInt(n));
      for (const n of [1, 2]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id(n),
          `https://kopje.test/ap/users/u${n}`,
          `u${n}`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id(n),
          `u${n}@example.com`,
        );
      }
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
        id(3),
      );
      const status = (
        n: number,
        author: number,
        visibility: string,
        mentions: number[],
        notified: number[],
        parent: { id?: number; uri?: string } = {},
      ) => {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_id, in_reply_to_uri, published_at)
					VALUES (?, ?, ?, ?, ?, ?, '2026-10-01T00:00:00.000Z')`,
          statusId(n),
          `https://kopje.test/ap/o/${n}`,
          id(author),
          visibility,
          parent.id === undefined ? null : statusId(parent.id),
          parent.uri ?? (parent.id === undefined ? null : `https://kopje.test/ap/o/${parent.id}`),
        );
        for (const m of mentions) {
          sql.exec("INSERT INTO status_mentions (status_id, account_id, silent) VALUES (?, ?, 0)", statusId(n), id(m));
        }
        for (const r of notified) {
          sql.exec(
            "INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES (?, 'mention', ?, ?)",
            id(r),
            id(author),
            statusId(n),
          );
        }
      };
      // u1 writes to u2, who answers; r writes to u1 in reply to a status never stored, and to u2, whose notification
      // is gone (cleared). A limited, a private and a public status mention u1 too.
      status(1, 1, "direct", [2], [2]);
      status(2, 2, "direct", [1], [1], { id: 1 });
      status(3, 3, "direct", [1], [1], { uri: "https://remote.example/objects/gone" });
      status(4, 3, "direct", [2], []);
      status(5, 3, "limited", [1], [1]);
      status(6, 2, "private", [1], [1]);
      status(7, 2, "public", [1], [1]);

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[CONVERSATIONS]],
      });
      const conversations = () =>
        sql
          .exec(
            `SELECT c.account_id, c.thread, c.participants, c.last_status_id, c.unread,
							(SELECT json_group_array(status_id) FROM conversation_statuses WHERE conversation_id = c.id) AS statuses
						FROM conversations c ORDER BY c.id`,
          )
          .toArray();
      expect(conversations()).toEqual([
        {
          account_id: id(1),
          thread: "https://kopje.test/ap/o/1",
          participants: JSON.stringify([id(2)]),
          last_status_id: statusId(2),
          unread: 1,
          statuses: JSON.stringify([statusId(1), statusId(2)]),
        },
        {
          account_id: id(2),
          thread: "https://kopje.test/ap/o/1",
          participants: JSON.stringify([id(1)]),
          last_status_id: statusId(2),
          unread: 0,
          statuses: JSON.stringify([statusId(1), statusId(2)]),
        },
        {
          account_id: id(1),
          thread: "https://remote.example/objects/gone",
          participants: JSON.stringify([id(3)]),
          last_status_id: statusId(3),
          unread: 1,
          statuses: JSON.stringify([statusId(3)]),
        },
      ]);
      // Every status has its thread: the start of its chain, or the uri a reply to a status never stored names.
      expect(sql.exec("SELECT id, thread FROM statuses ORDER BY id").toArray()).toEqual([
        { id: statusId(1), thread: "https://kopje.test/ap/o/1" },
        { id: statusId(2), thread: "https://kopje.test/ap/o/1" },
        { id: statusId(3), thread: "https://remote.example/objects/gone" },
        { id: statusId(4), thread: "https://kopje.test/ap/o/4" },
        { id: statusId(5), thread: "https://kopje.test/ap/o/5" },
        { id: statusId(6), thread: "https://kopje.test/ap/o/6" },
        { id: statusId(7), thread: "https://kopje.test/ap/o/7" },
      ]);
      // A deleted status leaves: the last status moves back, and a conversation with none left goes.
      sql.exec("DELETE FROM statuses WHERE id = ?", statusId(2));
      sql.exec("DELETE FROM statuses WHERE id = ?", statusId(3));
      expect(conversations()).toEqual([
        expect.objectContaining({ account_id: id(1), last_status_id: statusId(1), unread: 1 }),
        expect.objectContaining({ account_id: id(2), last_status_id: statusId(1), unread: 0 }),
      ]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0009_conversations threads a chain deeper than any walk and a cycle as the write path keeps them", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000003', 'https://remote.example/users/r', 'r', 'remote.example')",
      );
      const uri = (i: number) => `https://remote.example/objects/${i}`;
      // A chain of 5,000 replies, the first replying to a status never stored; and A and B replying to each other.
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
				INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_id, in_reply_to_uri, published_at)
				SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.example/objects/' || i, '100000000000000003',
					'direct', CASE WHEN i > 1 THEN CAST(200000000000000000 + i - 1 AS TEXT) END,
					'https://remote.example/objects/' || (i - 1), '2026-10-01T00:00:00.000Z'
				FROM n`,
      );
      for (const [id, parent] of [
        ["300000000000000001", "300000000000000002"],
        ["300000000000000002", "300000000000000001"],
      ]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_uri, published_at)
					VALUES (?, ?, '100000000000000003', 'direct', ?, '2026-10-01T00:00:00.000Z')`,
          id,
          `https://remote.example/objects/${id}`,
          `https://remote.example/objects/${parent}`,
        );
      }
      sql.exec("UPDATE statuses SET in_reply_to_id = '300000000000000002' WHERE id = '300000000000000001'");
      sql.exec("UPDATE statuses SET in_reply_to_id = '300000000000000001' WHERE id = '300000000000000002'");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS + 1)))).toMatchObject({ ok: true });
      const threads = (where: string) =>
        sql
          .exec(`SELECT DISTINCT thread FROM statuses WHERE ${where}`)
          .toArray()
          .map((row) => row.thread);
      // The whole chain takes the uri its first status names, however deep.
      expect(threads("id < '300000000000000000'")).toEqual([uri(0)]);
      // Neither status of the cycle starts a chain: each takes the uri it names.
      expect(threads("id = '300000000000000001'")).toEqual(["https://remote.example/objects/300000000000000002"]);
      expect(threads("id = '300000000000000002'")).toEqual(["https://remote.example/objects/300000000000000001"]);
      // Statuses written after take their parent's thread, which never changes.
      for (const [id, parent] of [
        ["400000000000000001", "200000000000005000"],
        ["400000000000000002", "300000000000000001"],
      ]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_id, in_reply_to_uri, published_at)
					VALUES (?, ?, '100000000000000003', 'direct', ?, 'https://remote.example/parent', '2026-10-01T00:00:00.000Z')`,
          id,
          `https://remote.example/objects/${id}`,
          parent,
        );
      }
      expect(threads("id = '400000000000000001'")).toEqual([uri(0)]);
      expect(threads("id = '400000000000000002'")).toEqual(["https://remote.example/objects/300000000000000002"]);
    });
  }, 60_000);

  it("0009_conversations threads a received status by the conversation its stored object names", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS)));
      const alice = "100000000000000001";
      const bob = "100000000000000002";
      const aliceUri = "https://kopje.test/ap/users/alice";
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, ?, 'alice')", alice, aliceUri);
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'alice@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://mastodon.example/users/bob', 'bob', 'mastodon.example')",
        bob,
      );
      const conversation = "tag:mastodon.example,2026-10-11:objectId=1:objectType=Conversation";
      const note = (n: number, extra: Record<string, unknown> = {}) => ({
        id: `https://mastodon.example/users/bob/statuses/${n}`,
        type: "Note",
        attributedTo: "https://mastodon.example/users/bob",
        to: [aliceUri],
        cc: [],
        published: `2026-10-11T12:0${n}:00Z`,
        content: `<p>${n}</p>`,
        tag: [{ type: "Mention", href: aliceUri }],
        conversation,
        ...extra,
      });
      // Stored before the upgrade: R naming its conversation, and S naming one too long to be one (as no release
      // stored a thread then, both without one).
      const before = (n: number, raw: Record<string, unknown>) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, raw)
					VALUES (?, ?, ?, 'direct', '2026-10-11T12:00:00.000Z', ?)`,
          `20000000000000000${n}`,
          raw.id,
          bob,
          JSON.stringify(raw),
        );
      const r = note(1);
      before(1, r);
      const s = note(5, { conversation: "x".repeat(4097) });
      before(5, s);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS + 1)))).toMatchObject({ ok: true });
      const threadOf = (uri: string) =>
        sql.exec<{ thread: string }>("SELECT thread FROM statuses WHERE uri = ?", uri).one().thread;
      expect([threadOf(r.id), threadOf(s.id)]).toEqual([conversation, s.id]);

      // After it, P replies to R and Q to P, and Q arrives first: all of them are in one thread and one conversation.
      // This build's code writes them, over the schema it ships.
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      // Alice accepts private mentions from anyone, so bob's reach her conversations (the default policy filters a
      // private mention from an account she does not follow).
      sql.exec("INSERT INTO notification_policies (account_id, for_private_mentions) VALUES (?, 'accept')", alice);
      const db = new Db(sql);
      const p = note(2, { inReplyTo: r.id });
      const q = note(3, { inReplyTo: p.id });
      for (const object of [q, p]) {
        const input = parseRemoteStatus(object);
        expect(input).not.toBeNull();
        const outcome = storeRemoteStatus(db, { id: bob, uri: "https://mastodon.example/users/bob" }, input!, {
          now: Date.parse("2026-10-11T13:00:00Z"),
          origin: "https://kopje.test",
          deliveredTo: alice,
          fetched: false,
        });
        expect(outcome).toMatchObject({ applied: true });
      }
      expect([r, p, q].map((n) => threadOf(n.id))).toEqual([conversation, conversation, conversation]);
      expect(sql.exec("SELECT count(*) AS n FROM conversations WHERE account_id = ?", alice).one()).toEqual({ n: 1 });
    });
  });

  it("0009_conversations reads each status a bounded number of times, and each direct one a few more", async () => {
    const migration = MIGRATIONS[CONVERSATIONS]!;
    const statements = migration.sql
      .replace(/--.*$/gm, "")
      .split("CREATE TRIGGER")[0]!
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, CONVERSATIONS)));
        for (const [n, domain] of [
          [1, null],
          [2, null],
          [3, "remote.example"],
        ] as const) {
          sql.exec(
            "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, ?)",
            String(100000000000000000n + BigInt(n)),
            `https://kopje.test/ap/users/u${n}`,
            `u${n}`,
            domain,
          );
          if (domain === null) {
            sql.exec(
              "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
              String(100000000000000000n + BigInt(n)),
              `u${n}@example.com`,
            );
          }
        }
        // One status in ten is direct, from u1 or r to u2 (notified), each the reply to the one before it of its
        // author; the rest are public.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_id, in_reply_to_uri, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i,
						CASE WHEN i % 20 = 0 THEN '100000000000000003' ELSE '100000000000000001' END,
						CASE WHEN i % 10 = 0 THEN 'direct' ELSE 'public' END,
						CASE WHEN i % 10 = 0 AND i > 20 THEN CAST(200000000000000000 + i - 20 AS TEXT) END,
						CASE WHEN i % 10 = 0 AND i > 20 THEN 'https://kopje.test/ap/o/' || (i - 20) END,
						'2026-10-01T00:00:00.000Z'
					FROM n`,
          count,
        );
        sql.exec(
          `INSERT INTO status_mentions (status_id, account_id) SELECT id, '100000000000000002' FROM statuses
					WHERE visibility = 'direct'`,
        );
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, status_id)
					SELECT '100000000000000002', 'mention', account_id, id FROM statuses WHERE visibility = 'direct'`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM conversation_statuses").one()).toEqual({ n: (count / 10) * 1.5 });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // A few reads per status added (its thread, from the start of its chain down, and its write), and a bounded number
    // per direct status (its mention, its notification, its two owners' rows), however long its reply chain: none per
    // pair.
    const added = 10_000 - 1000;
    expect(large - small).toBeLessThanOrEqual(6 * added + 20 * (added / 10));
  }, 60_000);

  it("upgrades a Store with 0014_account_notes_and_pins: notes and endorsements go with their account, endorsements with the follow", async () => {
    const at = NAMES.indexOf("0014_account_notes_and_pins");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      expect(tableNames(sql)).not.toContain("account_pins");
      const id = (n: number) => String(100000000000000000n + BigInt(n));
      for (const n of [1, 2]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id(n),
          `https://kopje.test/ap/users/u${n}`,
          `u${n}`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id(n),
          `u${n}@example.com`,
        );
      }
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
        id(3),
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0014_account_notes_and_pins"],
      });
      const pins = () => sql.exec("SELECT account_id, target_account_id FROM account_pins ORDER BY 1, 2").toArray();
      const note = (account: string, target: string, comment: string) =>
        sql.exec(
          "INSERT INTO account_notes (account_id, target_account_id, comment) VALUES (?, ?, ?)",
          account,
          target,
          comment,
        );
      for (const [account, target] of [
        [id(1), id(2)],
        [id(1), id(3)],
        [id(2), id(3)],
      ] as const) {
        sql.exec(
          "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
          account,
          target,
        );
        sql.exec("INSERT INTO account_pins (account_id, target_account_id) VALUES (?, ?)", account, target);
      }
      expect(() =>
        sql.exec("INSERT INTO account_pins (account_id, target_account_id) VALUES (?, ?)", id(1), id(2)),
      ).toThrow(/UNIQUE/);
      expect(() =>
        sql.exec("INSERT INTO account_pins (account_id, target_account_id) VALUES (?, ?)", id(1), id(1)),
      ).toThrow(/CHECK/);
      // Only a local account endorses or keeps notes.
      expect(() =>
        sql.exec("INSERT INTO account_pins (account_id, target_account_id) VALUES (?, ?)", id(3), id(1)),
      ).toThrow(/FOREIGN KEY/);
      expect(() => note(id(3), id(1), "x")).toThrow(/FOREIGN KEY/);
      note(id(1), id(3), "𝒜".repeat(2000));
      note(id(1), id(1), "me");
      expect(() => note(id(2), id(3), "")).toThrow(/CHECK/);
      expect(() => note(id(2), id(3), "a".repeat(2001))).toThrow(/CHECK/);
      expect(() => note(id(1), id(3), "again")).toThrow(/UNIQUE|PRIMARY KEY/);

      // A follow's end takes its endorsement, and only that one.
      sql.exec("DELETE FROM follows WHERE account_id = ? AND target_account_id = ?", id(1), id(3));
      expect(pins()).toEqual([
        { account_id: id(1), target_account_id: id(2) },
        { account_id: id(2), target_account_id: id(3) },
      ]);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", id(1));
      expect(pins()).toEqual([{ account_id: id(2), target_account_id: id(3) }]);
      expect(sql.exec("SELECT count(*) AS n FROM account_notes").one()).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store with 0018_status_pins_and_conversation_mutes: pins go with their status and account, mutes with their account", async () => {
    const at = NAMES.indexOf("0018_status_pins_and_conversation_mutes");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      expect(tableNames(sql)).not.toContain("status_pins");
      const id = (n: number) => String(100000000000000000n + BigInt(n));
      for (const n of [1, 2]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id(n),
          `https://kopje.test/ap/users/u${n}`,
          `u${n}`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id(n),
          `u${n}@example.com`,
        );
      }
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
        id(3),
      );
      for (const [status, author] of [
        [10, 1],
        [11, 1],
        [12, 2],
      ] as const) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?, ?, ?, 'public', '', '2026-10-01T00:00:00.000Z')`,
          id(status),
          `https://kopje.test/ap/o/${status}`,
          id(author),
        );
      }
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0018_status_pins_and_conversation_mutes"],
      });
      const pin = (account: string, status: string) =>
        sql.exec("INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)", account, status);
      const muteThread = (account: string, thread: string) =>
        sql.exec("INSERT INTO conversation_mutes (account_id, thread) VALUES (?, ?)", account, thread);
      pin(id(1), id(10));
      pin(id(1), id(11));
      pin(id(2), id(12));
      expect(() => pin(id(1), id(10))).toThrow(/UNIQUE|PRIMARY KEY/);
      // Only a local account pins or mutes.
      expect(() => pin(id(3), id(12))).toThrow(/FOREIGN KEY/);
      expect(() => muteThread(id(3), "https://kopje.test/ap/o/10")).toThrow(/FOREIGN KEY/);
      muteThread(id(1), "https://kopje.test/ap/o/10");
      muteThread(id(2), "https://kopje.test/ap/o/10");
      expect(() => muteThread(id(1), "https://kopje.test/ap/o/10")).toThrow(/UNIQUE|PRIMARY KEY/);
      const pins = () => sql.exec("SELECT account_id, status_id FROM status_pins ORDER BY 1, 2").toArray();
      // A pin goes with its status; a mute outlives the statuses of its thread.
      sql.exec("DELETE FROM statuses WHERE id = ?", id(10));
      expect(pins()).toEqual([
        { account_id: id(1), status_id: id(11) },
        { account_id: id(2), status_id: id(12) },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM conversation_mutes").one()).toEqual({ n: 2 });
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", id(1));
      expect(pins()).toEqual([{ account_id: id(2), status_id: id(12) }]);
      expect(sql.exec("SELECT account_id FROM conversation_mutes").toArray()).toEqual([{ account_id: id(2) }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store with 0022_reports: a report goes with its reporter and its account, not with a status", async () => {
    const at = NAMES.indexOf("0022_reports");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      expect(tableNames(sql)).not.toContain("reports");
      const id = (n: number) => String(100000000000000000n + BigInt(n));
      for (const n of [1, 2]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id(n),
          `https://kopje.test/ap/users/u${n}`,
          `u${n}`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id(n),
          `u${n}@example.com`,
        );
      }
      for (const n of [3, 4]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, 'remote.example')",
          id(n),
          `https://remote.example/users/r${n}`,
          `r${n}`,
        );
      }
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?, 'https://remote.example/objects/10', ?, 'public', '', '2026-10-01T00:00:00.000Z')`,
        id(10),
        id(3),
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0022_reports"],
      });
      let n = 0;
      const report = (reporter: string, target: string, columns: Record<string, SqlStorageValue> = {}) =>
        sql.exec(
          `INSERT INTO reports (account_id, target_account_id, uri, created_at${Object.keys(columns)
            .map((c) => `, ${c}`)
            .join("")})
					VALUES (?, ?, ?, '2026-10-12T00:00:00.000Z'${Object.keys(columns)
            .map(() => ", ?")
            .join("")})`,
          reporter,
          target,
          `https://kopje.test/actor#reports/${++n}`,
          ...Object.values(columns),
        );
      report(id(1), id(3), { status_ids: JSON.stringify([id(10)]) });
      report(id(1), id(4));
      report(id(2), id(3), { category: "violation", rule_ids: '["1"]' });
      expect(
        sql
          .exec(
            "SELECT status_ids, comment, category, rule_ids, forwarded FROM reports WHERE account_id = ? AND target_account_id = ?",
            id(1),
            id(4),
          )
          .one(),
      ).toEqual({
        status_ids: "[]",
        comment: "",
        category: "other",
        rule_ids: null,
        forwarded: 0,
      });
      // Only a local account reports, in Mastodon's categories, with arrays of ids and a Flag id of its own.
      expect(() => report(id(3), id(4))).toThrow(/FOREIGN KEY/);
      expect(() => report(id(1), id(3), { category: "rude" })).toThrow(/CHECK/);
      expect(() => report(id(1), id(3), { status_ids: "{}" })).toThrow(/CHECK/);
      expect(() => report(id(1), id(3), { rule_ids: '"1"' })).toThrow(/CHECK/);
      expect(() =>
        sql.exec(
          "INSERT INTO reports (account_id, target_account_id, uri, created_at) VALUES (?, ?, 'https://kopje.test/actor#reports/1', '')",
          id(1),
          id(3),
        ),
      ).toThrow(/UNIQUE/);
      const reports = () =>
        sql.exec("SELECT account_id, target_account_id, status_ids FROM reports ORDER BY id").toArray();
      // A deleted status stays named; the reported account's delete and the reporter's take their reports.
      sql.exec("DELETE FROM statuses WHERE id = ?", id(10));
      expect(reports()).toHaveLength(3);
      sql.exec("DELETE FROM accounts WHERE id = ?", id(4));
      expect(reports()).toEqual([
        { account_id: id(1), target_account_id: id(3), status_ids: JSON.stringify([id(10)]) },
        { account_id: id(2), target_account_id: id(3), status_ids: "[]" },
      ]);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", id(1));
      expect(reports()).toEqual([{ account_id: id(2), target_account_id: id(3), status_ids: "[]" }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store with 0010_markers: a new table whose rows go with their local account", async () => {
    // By name, not position: the files before it are whatever this build ships.
    const at = NAMES.indexOf("0010_markers");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000002', 'https://remote.example/users/r', 'r', 'remote.example')",
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0010_markers"],
      });
      const insert = (account: string, timeline: string, lastReadId: string) =>
        sql.exec(
          "INSERT INTO markers (account_id, timeline, last_read_id, updated_at) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')",
          account,
          timeline,
          lastReadId,
        );
      insert(alice, "home", "1");
      insert(alice, "notifications", "2");
      expect(() => insert(alice, "home", "3")).toThrow(/UNIQUE constraint failed/);
      expect(() => insert(alice, "public", "3")).toThrow(/CHECK constraint failed/);
      expect(() => insert(alice, "home", "")).toThrow(/CHECK constraint failed/);
      expect(() => sql.exec("UPDATE markers SET last_read_id = ? WHERE timeline = 'home'", "a".repeat(256))).toThrow(
        /CHECK constraint failed/,
      );
      // Only a local account has markers.
      expect(() => insert("100000000000000002", "home", "1")).toThrow(/FOREIGN KEY constraint failed/);
      expect(sql.exec("SELECT version FROM markers").toArray()).toEqual([{ version: 0 }, { version: 0 }]);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      expect(sql.exec("SELECT count(*) AS n FROM markers").one()).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store with 0017_notification_groups: stored notifications stay ungrouped, and new ones are indexed by group", async () => {
    const at = NAMES.indexOf("0017_notification_groups");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const bob = "100000000000000002";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
        bob,
      );
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", alice, bob);

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0017_notification_groups"],
      });
      expect(sql.exec("SELECT type, group_key FROM notifications").toArray()).toEqual([
        { type: "follow", group_key: null },
      ]);
      sql.exec(
        "INSERT INTO notifications (account_id, type, from_account_id, status_id, group_key) VALUES (?, 'mention', ?, NULL, 'follow-1')",
        alice,
        bob,
      );
      const plan = sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE account_id = ? AND group_key = ? ORDER BY id DESC",
          alice,
          "follow-1",
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("notifications_group");
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      expect(sql.exec("SELECT count(*) AS n FROM notifications").one()).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0017_notification_groups reads each stored notification a bounded number of times, however many there are", async () => {
    const index = NAMES.indexOf("0017_notification_groups");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice')",
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(200000000000000000 + i AS TEXT),
						'https://remote.example/users/u' || i, 'u' || i, 'remote.example' FROM n`,
          count,
        );
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id)
					SELECT '100000000000000001', 'follow', id FROM accounts WHERE domain = 'remote.example'`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // The column is added without a pass, and the partial index's build reads each notification once.
    expect(large - small).toBeLessThanOrEqual(3 * (10_000 - 1000));
  }, 60_000);

  it("upgrades a Store with 0020_notification_policies: stored notifications stay shown, and the new tables go with their accounts and statuses", async () => {
    const at = NAMES.indexOf("0020_notification_policies");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const bob = "100000000000000002";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
        bob,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES ('200000000000000001', 'https://remote.example/o/1', ?, 'direct', '', '2026-10-01T00:00:00.000Z')`,
        bob,
      );
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", alice, bob);

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0020_notification_policies"],
      });
      expect(sql.exec("SELECT type, filtered FROM notifications").toArray()).toEqual([{ type: "follow", filtered: 0 }]);
      const plan = sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE account_id = ? AND filtered = 0 ORDER BY id DESC",
          alice,
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("notifications_unfiltered");
      // The policy's defaults, and its choices limited to accept, filter and drop.
      sql.exec("INSERT INTO notification_policies (account_id) VALUES (?)", alice);
      expect(
        sql
          .exec(
            "SELECT for_not_following, for_not_followers, for_new_accounts, for_private_mentions, for_limited_accounts FROM notification_policies",
          )
          .one(),
      ).toEqual({
        for_not_following: "accept",
        for_not_followers: "accept",
        for_new_accounts: "accept",
        for_private_mentions: "filter",
        for_limited_accounts: "filter",
      });
      expect(() => sql.exec("UPDATE notification_policies SET for_new_accounts = 'block'")).toThrow(/CHECK/);
      // Only a local account has a policy, permissions, requests or jobs; a sender may be remote.
      expect(() => sql.exec("INSERT INTO notification_policies (account_id) VALUES (?)", bob)).toThrow(/FOREIGN KEY/);
      sql.exec("INSERT INTO notification_permissions (account_id, from_account_id) VALUES (?, ?)", alice, bob);
      expect(() =>
        sql.exec("INSERT INTO notification_permissions (account_id, from_account_id) VALUES (?, ?)", alice, bob),
      ).toThrow(/UNIQUE|PRIMARY KEY/);
      sql.exec(
        "INSERT INTO notification_requests (account_id, from_account_id, last_status_id) VALUES (?, ?, '200000000000000001')",
        alice,
        bob,
      );
      expect(() =>
        sql.exec("INSERT INTO notification_requests (account_id, from_account_id) VALUES (?, ?)", alice, bob),
      ).toThrow(/UNIQUE/);
      sql.exec(
        "INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor) VALUES (?, ?, 'accept', 2)",
        alice,
        bob,
      );
      // A request's last status goes to null with its status.
      sql.exec("DELETE FROM statuses WHERE id = '200000000000000001'");
      expect(sql.exec("SELECT last_status_id FROM notification_requests").toArray()).toEqual([
        { last_status_id: null },
      ]);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      for (const table of [
        "notification_policies",
        "notification_permissions",
        "notification_requests",
        "notification_request_jobs",
      ]) {
        expect([table, sql.exec(`SELECT count(*) AS n FROM ${table}`).one()]).toEqual([table, { n: 0 }]);
      }
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0020_notification_policies reads each stored notification a bounded number of times, however many there are", async () => {
    const index = NAMES.indexOf("0020_notification_policies");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice')",
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(200000000000000000 + i AS TEXT),
						'https://remote.example/users/u' || i, 'u' || i, 'remote.example' FROM n`,
          count,
        );
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id)
					SELECT '100000000000000001', 'follow', id FROM accounts WHERE domain = 'remote.example'`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // The column is added without a pass, and the partial index's build reads each notification once.
    expect(large - small).toBeLessThanOrEqual(3 * (10_000 - 1000));
  }, 60_000);

  it("upgrades a Store with 0019_tag_normalization: hashtag names as Mastodon normalizes them, merged where they meet", async () => {
    const index = NAMES.indexOf("0019_tag_normalization");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      const [alice, bob] = ["100000000000000001", "100000000000000002"];
      for (const [id, name] of [
        [alice, "alice"],
        [bob, "bob"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/' || ?, ?, NULL)",
          id,
          name,
          name,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ? || '@example.com', X'00', X'00', 'k')",
          id,
          name,
        );
      }
      const status = (n: number, account: string, visibility: string, minute: number) => {
        const id = String(200000000000000000n + BigInt(n));
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, ?, ?)",
          id,
          `https://kopje.test/ap/o/${n}`,
          account,
          visibility,
          `2026-10-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
        );
        return id;
      };
      const tag = (statusId: string, name: string, isPublic: number) =>
        sql.exec("INSERT INTO status_tags (status_id, name, public) VALUES (?, ?, ?)", statusId, name, isPublic);
      // Names as NFKC and lowercase left them.
      const both = status(1, alice, "public", 1);
      tag(both, "café", 1);
      tag(both, "cafe", 1);
      const accented = status(2, alice, "unlisted", 2);
      tag(accented, "café", 0);
      tag(accented, "i\u0307stanbul", 0);
      tag(accented, "\u0301", 0);
      const hidden = status(3, alice, "private", 3);
      tag(hidden, "blåhaj", 0);
      const bobs = status(4, bob, "public", 4);
      tag(bobs, "blåhaj", 1);
      tag(bobs, "cats", 1);
      // alice followed cafe before café; bob followed café first, then cafe, and a name that becomes empty.
      for (const [account, name] of [
        [alice, "cafe"],
        [bob, "café"],
        [alice, "café"],
        [bob, "cafe"],
        [bob, "\u0301"],
        [alice, "cats"],
      ] as const) {
        sql.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, ?)", account, name);
      }
      // alice featured Café first, then cafe and BLÅHAJ; bob only blahaj, before any status of his had it (counted 0).
      const feature = (id: string, account: string, name: string, display: string) =>
        sql.exec(
          `INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count, last_status_at)
					VALUES (?, ?, ?, ?, 0, NULL)`,
          id,
          account,
          name,
          display,
        );
      feature("700000000000000001", alice, "café", "Café");
      feature("700000000000000002", alice, "cafe", "cafe");
      feature("700000000000000003", alice, "blåhaj", "BLÅHAJ");
      feature("700000000000000004", bob, "blahaj", "blahaj");

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[index]],
      });
      expect(sql.exec("SELECT status_id, name, public FROM status_tags ORDER BY status_id, name").toArray()).toEqual([
        { status_id: both, name: "cafe", public: 1 },
        { status_id: accented, name: "cafe", public: 0 },
        { status_id: accented, name: "istanbul", public: 0 },
        { status_id: hidden, name: "blahaj", public: 0 },
        { status_id: bobs, name: "blahaj", public: 1 },
        { status_id: bobs, name: "cats", public: 1 },
      ]);
      expect(sql.exec("SELECT id, account_id, name FROM tag_follows ORDER BY id").toArray()).toEqual([
        { id: 1, account_id: alice, name: "cafe" },
        { id: 2, account_id: bob, name: "cafe" },
        { id: 6, account_id: alice, name: "cats" },
      ]);
      // The earliest featured hashtag of each name stays, recounted from its account's public and unlisted statuses.
      expect(
        sql
          .exec(
            "SELECT id, account_id, name, display_name, statuses_count, last_status_at FROM featured_tags ORDER BY id",
          )
          .toArray(),
      ).toEqual([
        {
          id: "700000000000000001",
          account_id: alice,
          name: "cafe",
          display_name: "Café",
          statuses_count: 2,
          last_status_at: "2026-10-01T00:02:00.000Z",
        },
        {
          id: "700000000000000003",
          account_id: alice,
          name: "blahaj",
          display_name: "BLÅHAJ",
          statuses_count: 0,
          last_status_at: null,
        },
        {
          id: "700000000000000004",
          account_id: bob,
          name: "blahaj",
          display_name: "blahaj",
          statuses_count: 1,
          last_status_at: "2026-10-01T00:04:00.000Z",
        },
      ]);
      // No Remove is queued for the featured hashtag that went, and the helper tables are gone.
      expect(sql.exec("SELECT count(*) AS n FROM outbound_activities").one()).toEqual({ n: 0 });
      expect(tableNames(sql)).not.toEqual(expect.arrayContaining(["tag_renames"]));
      expect(tableNames(sql)).not.toEqual(expect.arrayContaining(["tag_folds"]));
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0019_tag_normalization names each stored name as normalizeTag names what it was made from", async () => {
    const index = NAMES.indexOf("0019_tag_normalization");
    // Every letter of ASCIIFolding's table, every character of the first blocks (Latin to Thai, combining marks and
    // connectors included), Japanese, fullwidth forms, and every 97th code point beyond, each between two letters;
    // and some whole names. Characters the runtime does not know are left out: the migration judges by Unicode 17.
    const samples = [
      ..."ÀÁÂÃÄÅàáâãäåĀāĂăĄąÇçĆćĈĉĊċČčÐðĎďĐđÈÉÊËèéêëĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħÌÍÎÏìíîïĨĩĪīĬĭĮįİıĴĵĶķĸĹĺĻļĽľĿŀŁłÑñŃńŅņŇňŉŊŋÒÓÔÕÖØòóôõöøŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšſŢţŤťŦŧÙÚÛÜùúûüŨũŪūŬŭŮůŰűŲųŴŵÝýÿŶŷŸŹźŻżŽž",
    ];
    const ranges = [
      [0x20, 0xfff, 1],
      [0x1e00, 0x206f, 1],
      [0x3000, 0x30ff, 1],
      [0xff00, 0xffef, 1],
      [0x1000, 0x10ffff, 97],
    ] as const;
    for (const [from, to, step] of ranges) {
      for (let c = from; c <= to; c += step) {
        const char = String.fromCodePoint(c);
        if ((c < 0xd800 || c > 0xdfff) && !/\p{Cn}/u.test(char)) {
          samples.push(`x${char}y`);
        }
      }
    }
    samples.push(
      "İstanbul",
      "Café",
      "BLÅHAJ",
      "ｶﾞ",
      "か゛",
      "ไทย\u0E47",
      "a\u200Cb",
      "e\u0301",
      "Ⅻ",
      "ﬁ",
      "\uFDFA",
      "\u0301",
    );
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL)",
      );
      // One status for each, so no two names meet.
      const stored = samples.map((sample) => sample.normalize("NFKC").toLowerCase());
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, '100000000000000001', 'public',
					'2026-10-01T00:00:00.000Z' FROM n`,
        samples.length,
      );
      sql.exec(
        `INSERT INTO status_tags (status_id, name, public)
				SELECT CAST(200000000000000001 + key AS TEXT), value, 1 FROM json_each(?)`,
        JSON.stringify(stored),
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({ ok: true });
      const names = new Map(
        sql
          .exec<{ status_id: string; name: string }>("SELECT status_id, name FROM status_tags")
          .toArray()
          .map((row) => [Number(BigInt(row.status_id) - 200000000000000001n), row.name]),
      );
      const mismatches = samples
        .map((sample, i) => ({ sample, migrated: names.get(i) ?? "", normalized: normalizeTag(sample) }))
        .filter(({ migrated, normalized }) => migrated !== normalized);
      expect(mismatches).toEqual([]);
      // Not vacuous: names were folded and cut, and one that leaves nothing went.
      expect(names.get(samples.indexOf("Café"))).toBe("cafe");
      expect(names.get(samples.indexOf("İstanbul"))).toBe("istanbul");
      expect(names.has(samples.indexOf("\u0301"))).toBe(false);
    });
  }, 60_000);

  it("0019_tag_normalization counts the visibilities the policy names", () => {
    const migration = MIGRATIONS.find((m) => m.name === "0019_tag_normalization")!;
    expect(migration.sql).toContain(`s.visibility IN ${DISTRIBUTABLE_SQL}`);
  });

  it("0019_tag_normalization reads each hashtag row a bounded number of times, however many there are", async () => {
    const index = NAMES.indexOf("0019_tag_normalization");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        // `count` local accounts, each with a public status tagged café, cafe and cats, follows of café and cafe, and
        // cafe and café featured: every row is renamed or merged.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(100000000000000000 + i AS TEXT),
						'https://kopje.test/ap/users/u' || i, 'u' || i, NULL FROM n`,
          count,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
					SELECT id, id || '@example.com', X'00', X'00', 'k' FROM accounts`,
        );
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(100000000000000000 + CAST(id AS INTEGER) AS TEXT), 'https://kopje.test/ap/o/' || id, id, 'public',
						'2026-10-01T00:00:00.000Z' FROM accounts`,
        );
        sql.exec(
          `INSERT INTO status_tags (status_id, name, public)
					SELECT id, 'café', 1 FROM statuses UNION ALL SELECT id, 'cafe', 1 FROM statuses
					UNION ALL SELECT id, 'cats', 1 FROM statuses`,
        );
        sql.exec(
          `INSERT INTO tag_follows (account_id, name)
					SELECT id, 'café' FROM accounts UNION ALL SELECT id, 'cafe' FROM accounts`,
        );
        sql.exec(
          `INSERT INTO featured_tags (id, account_id, name, display_name)
					SELECT CAST(500000000000000000 + 2 * CAST(id AS INTEGER) - 200000000000000000 AS TEXT), id, 'cafe', 'cafe'
						FROM accounts
					UNION ALL SELECT CAST(500000000000000001 + 2 * CAST(id AS INTEGER) - 200000000000000000 AS TEXT), id, 'café',
						'Café' FROM accounts`,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(
          sql
            .exec(
              `SELECT (SELECT count(*) FROM status_tags WHERE name = 'cafe') AS tagged,
								(SELECT count(*) FROM tag_follows WHERE name = 'cafe') AS followed,
								(SELECT count(*) FROM featured_tags WHERE name = 'cafe' AND statuses_count = 1) AS featured`,
            )
            .one(),
        ).toEqual({ tagged: count, followed: count, featured: count });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // Per account added: three hashtag rows, two follows and two featured hashtags, each read a few times (the pass
    // that finds the names, the merge, the rename) with lookups by index, and one status walked by the recount.
    const added = 7 * (10_000 - 1000);
    expect(large - small).toBeLessThanOrEqual(10 * added);
  }, 120_000);

  it("0019_tag_normalization merges many spellings of one name for many accounts in linear work", async () => {
    const index = NAMES.indexOf("0019_tag_normalization");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    // `accounts` accounts, each following dogs and then one of `spellings` names that all become cafe (two combining
    // marks, which a hashtag cannot hold, between caf and e), each name also on a status: a merge that looked up every
    // spelling of the new name for each follow would grow with their product.
    const measure = async (accounts: number, spellings: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(100000000000000000 + i AS TEXT),
						'https://kopje.test/ap/users/u' || i, 'u' || i, NULL FROM n`,
          accounts,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
					SELECT id, id || '@example.com', X'00', X'00', 'k' FROM accounts`,
        );
        const spelling = (i: string) => `'caf' || char(0x0300 + ${i} % 16) || char(0x0300 + ${i} / 16) || 'e'`;
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, '100000000000000001', 'public',
						'2026-10-01T00:00:00.000Z' FROM n`,
          spellings,
        );
        sql.exec(
          `INSERT INTO status_tags (status_id, name, public)
					SELECT id, ${spelling("(CAST(id AS INTEGER) - 200000000000000000)")}, 1 FROM statuses`,
        );
        sql.exec("INSERT INTO tag_follows (account_id, name) SELECT id, 'dogs' FROM accounts ORDER BY id");
        sql.exec(
          `INSERT INTO tag_follows (account_id, name)
					SELECT id, ${spelling("(CAST(id AS INTEGER) % ?1)")} FROM accounts ORDER BY id`,
          spellings,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(
          sql
            .exec(
              `SELECT (SELECT count(DISTINCT name) FROM status_tags) AS names,
								(SELECT count(*) FROM tag_follows WHERE name = 'cafe') AS followed`,
            )
            .one(),
        ).toEqual({ names: 1, followed: accounts });
        return read;
      });
    };
    const small = await measure(400, 16);
    const large = await measure(4000, 160);
    // Per account added: two follows; per spelling added: a status, its hashtag row and the spelling's rename, each
    // read a few times with lookups by index.
    const added = 2 * (4000 - 400) + 3 * (160 - 16);
    expect(large - small).toBeLessThanOrEqual(10 * added);
  }, 120_000);

  it("upgrades a Store with 0011_scheduled_statuses: uploads stay as they were, and scheduled statuses hold theirs and go with their account", async () => {
    const index = NAMES.indexOf("0011_scheduled_statuses");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, file_token, gc_at)
				VALUES ('800000000000000001', ?, 'image', 'https://kopje.test/files/t/full', 't', '2026-10-13T00:00:00.000Z')`,
        alice,
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[index]],
      });
      expect(sql.exec("SELECT scheduled_status_id, gc_at FROM media_attachments").toArray()).toEqual([
        { scheduled_status_id: null, gc_at: "2026-10-13T00:00:00.000Z" },
      ]);
      const schedule = (id: string, at = "2026-10-20T00:00:00.000Z", params = "{}") =>
        sql.exec(
          "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, ?)",
          id,
          alice,
          at,
          params,
        );
      schedule("600000000000000001");
      sql.exec("UPDATE media_attachments SET scheduled_status_id = '600000000000000001', gc_at = NULL");
      // The time in the one form the module writes, params a bounded JSON object, and an upload held or attached.
      expect(() => schedule("600000000000000002", "2026-10-20T00:00:00Z")).toThrow(/CHECK/);
      expect(() => schedule("600000000000000002", "2026-10-20T00:00:00.000Z", "[]")).toThrow(/CHECK/);
      expect(() =>
        schedule("600000000000000002", "2026-10-20T00:00:00.000Z", JSON.stringify({ text: "x".repeat(131072) })),
      ).toThrow(/CHECK/);
      sql.exec(
        "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES ('200000000000000001', 'https://kopje.test/ap/o/1', ?, 'public', '2026-01-01T00:00:00.000Z')",
        alice,
      );
      expect(() => sql.exec("UPDATE media_attachments SET status_id = '200000000000000001'")).toThrow(/CHECK/);
      // Deleting the scheduled status lets the upload go; deleting the account deletes its scheduled statuses.
      sql.exec("DELETE FROM scheduled_statuses WHERE id = '600000000000000001'");
      expect(sql.exec("SELECT scheduled_status_id FROM media_attachments").toArray()).toEqual([
        { scheduled_status_id: null },
      ]);
      schedule("600000000000000003");
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      expect(sql.exec("SELECT count(*) AS n FROM scheduled_statuses").one()).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0011_scheduled_statuses reads each stored upload a bounded number of times, however many there are", async () => {
    const index = NAMES.indexOf("0011_scheduled_statuses");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO media_attachments (id, account_id, type, url) SELECT CAST(800000000000000000 + i AS TEXT),
						'100000000000000001', 'image', 'https://kopje.test/files/' || i FROM n`,
          count,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // The column's check and the partial index's build each read an upload once, nothing per pair of rows.
    expect(large - small).toBeLessThanOrEqual(5 * (10_000 - 1000));
  }, 60_000);

  it("upgrades a Store with 0013_polls: new tables whose rows go with their status and account, and edits keep their history", async () => {
    const index = NAMES.indexOf("0013_polls");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const remote = "100000000000000002";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
        remote,
      );
      sql.exec(
        "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES ('200000000000000001', 'https://kopje.test/ap/o/1', ?, 'public', '2026-01-01T00:00:00.000Z')",
        alice,
      );
      sql.exec(
        "INSERT INTO status_edits (status_id, content, created_at) VALUES ('200000000000000001', 'old', '2026-01-01T00:00:00.000Z')",
      );

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[index]],
      });
      expect(sql.exec("SELECT poll_options FROM status_edits").toArray()).toEqual([{ poll_options: null }]);
      const poll = (options: string, tallies: string, expiresAt: string | null = "2026-01-02T00:00:00.000Z") =>
        sql.exec(
          "INSERT INTO polls (status_id, options, tallies, expires_at) VALUES ('200000000000000001', ?, ?, ?)",
          options,
          tallies,
          expiresAt,
        );
      // As many counts as choices, at least one choice and at most 100, and a time in the one form the Store writes.
      expect(() => poll('["a","b"]', "[0]")).toThrow(/CHECK/);
      expect(() => poll("[]", "[]")).toThrow(/CHECK/);
      expect(() => poll(JSON.stringify(Array.from({ length: 101 }, String)), "[]")).toThrow(/CHECK/);
      expect(() => poll('["a","b"]', "[0,0]", "2026-01-02T00:00:00Z")).toThrow(/CHECK/);
      poll('["a","b"]', "[0,0]");
      const vote = (account: string, choice: number) =>
        sql.exec(
          "INSERT INTO poll_votes (poll_id, account_id, choice) VALUES ('200000000000000001', ?, ?)",
          account,
          choice,
        );
      vote(remote, 0);
      expect(() => vote(remote, 0)).toThrow(/UNIQUE/);
      vote(alice, 1);
      expect(() => sql.exec("UPDATE status_edits SET poll_options = '{}'")).toThrow(/CHECK/);
      // A vote goes with its account; the poll and its votes go with the status.
      sql.exec("DELETE FROM accounts WHERE id = ?", remote);
      expect(sql.exec("SELECT account_id FROM poll_votes").toArray()).toEqual([{ account_id: alice }]);
      sql.exec("DELETE FROM statuses WHERE id = '200000000000000001'");
      expect(sql.exec("SELECT (SELECT count(*) FROM polls) + (SELECT count(*) FROM poll_votes) AS n").one()).toEqual({
        n: 0,
      });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("upgrades a Store with 0016_tags: followed and featured hashtags of local accounts, which go with the account, and whether each actor was sent with its featured collections", async () => {
    const index = NAMES.indexOf("0016_tags");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const remote = "100000000000000002";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
        remote,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[index]],
      });
      const followTag = (account: string, name: string) =>
        sql.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, ?)", account, name);
      const featureTag = (id: string, account: string, name: string) =>
        sql.exec(
          "INSERT INTO featured_tags (id, account_id, name, display_name) VALUES (?, ?, ?, ?)",
          id,
          account,
          name,
          name,
        );
      // No actor has been sent with its featured collections yet.
      expect(sql.exec("SELECT featured_announced FROM local_accounts").toArray()).toEqual([{ featured_announced: 0 }]);
      expect(() => sql.exec("UPDATE local_accounts SET featured_announced = 2")).toThrow(/CHECK/);
      followTag(alice, "cats");
      expect(() => followTag(alice, "cats")).toThrow(/UNIQUE/);
      expect(() => followTag(alice, "")).toThrow(/CHECK/);
      // Only a local account follows or features a hashtag.
      expect(() => followTag(remote, "cats")).toThrow(/FOREIGN KEY/);
      featureTag("700000000000000001", alice, "cats");
      expect(() => featureTag("700000000000000002", alice, "cats")).toThrow(/UNIQUE/);
      expect(() => featureTag("7", alice, "dogs")).toThrow(/CHECK/);
      expect(() => featureTag("700000000000000003", remote, "dogs")).toThrow(/FOREIGN KEY/);
      expect(() => sql.exec("UPDATE featured_tags SET statuses_count = -1")).toThrow(/CHECK/);
      // Both go with the account.
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      expect(
        sql.exec("SELECT (SELECT count(*) FROM tag_follows) + (SELECT count(*) FROM featured_tags) AS n").one(),
      ).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
  it("upgrades a Store with 0015_media_shown: media only earlier versions of one status name goes back to it, unshown", async () => {
    const index = NAMES.indexOf("0015_media_shown");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)))).toMatchObject({ ok: true });
      const [alice, bob] = ["100000000000000001", "100000000000000002"];
      for (const [id, name] of [
        [alice, "alice"],
        [bob, "bob"],
      ] as const) {
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain, avatar_url) VALUES (?, ?, ?, NULL, ?)`,
          id,
          `https://kopje.test/ap/users/${name}`,
          name,
          `https://kopje.test/media/${name}-avatar/full.png`,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id,
          `${name}@example.com`,
        );
      }
      const [edited, other] = ["200000000000000001", "200000000000000002"];
      for (const id of [edited, other]) {
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, 'public', '2026-01-01T00:00:00.000Z')",
          id,
          `https://kopje.test/ap/o/${id}`,
          alice,
        );
      }
      const later = (ms: number) => new Date(Date.now() + ms).toISOString();
      const HOUR = 60 * 60 * 1000;
      // id: [account, status_id, gc_at, token, url]
      const rows: Record<string, [string, string | null, string | null, string | null, string]> = {
        // Shown now; kept for good by the cutover; detached by an edit a day ago, or an hour and a half before its
        // sweep, or half an hour before it; doomed.
        "800000000000000001": [alice, edited, null, "t1", "https://kopje.test/media/t1/full.png"],
        "800000000000000002": [alice, null, null, "t2", "https://kopje.test/media/t2/full.png"],
        "800000000000000003": [alice, null, later(23 * HOUR), "t3", "https://kopje.test/media/t3/full.png"],
        "800000000000000004": [alice, null, later(HOUR / 2), "t4", "https://kopje.test/media/t4/full.png"],
        "800000000000000005": [alice, null, "1970-01-01T00:00:00.000Z", "t5", "https://kopje.test/media/t5/full.png"],
        // Named by earlier versions of two statuses; named by none; alice's avatar; bob's; a remote file.
        "800000000000000006": [alice, null, null, "t6", "https://kopje.test/media/t6/full.png"],
        "800000000000000007": [alice, null, null, "t7", "https://kopje.test/media/t7/full.png"],
        "800000000000000008": [alice, null, null, "alice-avatar", "https://kopje.test/media/alice-avatar/full.png"],
        "800000000000000009": [bob, null, null, "t9", "https://kopje.test/media/t9/full.png"],
        "800000000000000010": [alice, null, null, null, "https://remote.example/a.png"],
      };
      for (const [id, [account, status, gcAt, token, url]] of Object.entries(rows)) {
        sql.exec(
          "INSERT INTO media_attachments (id, account_id, status_id, type, url, file_token, gc_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          id,
          account,
          status,
          "image",
          url,
          token,
          gcAt,
        );
      }
      const named = (ids: string[]) => JSON.stringify(ids.map((id) => ({ id, type: "image", url: rows[id]?.[4] })));
      const edit = (status: string, media: string) =>
        sql.exec(
          "INSERT INTO status_edits (status_id, content, media_json, created_at) VALUES (?, 'old', ?, '2026-01-01T00:00:00.000Z')",
          status,
          media,
        );
      edit(edited, named(["800000000000000001", "800000000000000002", "800000000000000003", "800000000000000004"]));
      edit(edited, named(["800000000000000005", "800000000000000006", "800000000000000008", "800000000000000009"]));
      edit(edited, named(["800000000000000010"]));
      edit(edited, '{"id":"800000000000000007"}');
      edit(other, named(["800000000000000006"]));

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, index + 1)))).toMatchObject({
        ok: true,
        applied: [NAMES[index]],
      });
      const after = sql
        .exec<{ id: string; status_id: string | null; shown: number; gc_at: string | null }>(
          "SELECT id, status_id, shown, gc_at FROM media_attachments ORDER BY id",
        )
        .toArray();
      const linked = (id: string) => ({ id, status_id: edited, shown: 0, gc_at: null });
      const unchanged = (id: string) => ({ id, status_id: rows[id]?.[1], shown: 1, gc_at: rows[id]?.[2] });
      expect(after).toEqual([
        unchanged("800000000000000001"),
        linked("800000000000000002"),
        linked("800000000000000003"),
        ...[4, 5, 6, 7, 8, 9, 10].map((n) => unchanged(String(800000000000000000n + BigInt(n)))),
      ]);
      // Unshown media has a status; the index seeks what statuses show.
      expect(() => sql.exec("UPDATE media_attachments SET shown = 0 WHERE id = '800000000000000007'")).toThrow(/CHECK/);
      expect(() => sql.exec("UPDATE media_attachments SET shown = 2 WHERE id = '800000000000000001'")).toThrow(/CHECK/);
      expect(
        sql
          .exec<{ name: string }>("SELECT name FROM pragma_index_info('media_attachments_status') ORDER BY seqno")
          .toArray(),
      ).toEqual([{ name: "status_id" }, { name: "shown" }, { name: "position" }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("0015_media_shown reads each upload and each edit a bounded number of times, however many there are", async () => {
    const index = NAMES.indexOf("0015_media_shown");
    const statements = (MIGRATIONS[index]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (count: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, index)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        );
        // Each status shows one upload, and its earlier version names another, kept unattached.
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, '100000000000000001', 'public',
						'2026-01-01T00:00:00.000Z' FROM n`,
          count,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO media_attachments (id, account_id, status_id, type, url, file_token)
					SELECT CAST(800000000000000000 + i * 2 + k AS TEXT), '100000000000000001',
						CASE k WHEN 0 THEN CAST(200000000000000000 + i AS TEXT) END, 'image', 'https://kopje.test/media/' || i || '-' || k,
						i || '-' || k
					FROM n, (SELECT 0 AS k UNION ALL SELECT 1)`,
          count,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO status_edits (status_id, content, media_json, created_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'old',
						json_array(json_object('id', CAST(800000000000000000 + i * 2 AS TEXT)),
							json_object('id', CAST(800000000000000000 + i * 2 + 1 AS TEXT))),
						'2026-01-01T00:00:00.000Z' FROM n`,
          count,
        );
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM media_attachments WHERE shown = 0").one()).toEqual({ n: count });
        return read;
      });
    };
    const small = await measure(1000);
    const large = await measure(10_000);
    // The column's check and the index build read each upload once, the link each edit's media once and each named
    // upload, its status and its account once: nothing per pair of rows.
    expect(large - small).toBeLessThanOrEqual(20 * (10_000 - 1000));
  }, 60_000);

  it("stays readonly with exact bookkeeping when a file fails, and lets a fixed build continue", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const broken = [
        ...MIGRATIONS,
        { name: "9999_broken", sql: "CREATE TABLE half_done (a); INSERT INTO missing VALUES (1);" },
      ];
      const k = kernel(state, broken);

      const result = await upgradeAll(k);
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed", bookmark: expect.any(String) });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual(NAMES);
      expect(tableNames(state.storage.sql)).not.toContain("half_done");
      expect(await k.health(BUILD)).toMatchObject({ readonly: true, hold: "upgrade-failed" });
      await expect(k.execute(BUILD, countSettings, undefined)).rejects.toThrow("schema-pending");

      // The same build does not retry on its own; rescue RPCs keep working.
      expect(await upgradeAll(k)).toMatchObject({ ok: false, detail: "held" });
      expect(await kernel(state, broken).version()).toEqual({
        build: BUILD,
        expected: "9999_broken",
        applied: LATEST,
      });

      // A fix-forward deploy (new build, corrected file) clears the hold and upgrades.
      const fixed = [...MIGRATIONS, { name: "9999_fixed", sql: "CREATE TABLE fixed (a);" }];
      expect(await upgradeAll(kernel(state, fixed, { build: "next" }))).toMatchObject({
        ok: true,
        applied: ["9999_fixed"],
      });
    });
  });

  it("re-reads bookkeeping after an error thrown once the writes were already durable", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      let thrown = false;
      // Throws once, right after the transaction that recorded 9999_extra committed.
      const timesOutAfterCommit = <T>(fn: () => T): T => {
        const value = state.storage.transactionSync(fn);
        if (!thrown && bookkeeping(state.storage.sql).some((m) => m.name === "9999_extra")) {
          thrown = true;
          throw new Error("Durable Object storage operation exceeded timeout");
        }
        return value;
      };
      const k = kernel(state, [...MIGRATIONS, { name: "9999_extra", sql: "CREATE TABLE extra (a);" }], {
        transaction: timesOutAfterCommit,
      });

      const result = await upgradeAll(k);
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(!result.ok && result.detail).toContain("9999_extra (recorded: true)");
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual([...NAMES, "9999_extra"]);
      expect(tableNames(state.storage.sql)).toContain("extra");

      // The schema is complete but the Store stays readonly: reads pass, writes are refused.
      expect(await k.health(BUILD)).toMatchObject({ schema: { status: "current" }, readonly: true });
      expect(await k.execute(BUILD, countSettings, undefined)).toBe(0);
      await expect(k.execute(BUILD, putSetting, "domain")).rejects.toThrow("kopje-maintenance: upgrade-failed");
    });
  });

  it("serves read and session operations and refuses writes while held readonly", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      const hold = { reason: "upgrade-failed", build: BUILD, detail: "test", at: 0 };
      state.storage.sql.exec("INSERT INTO kopje_state (name, value) VALUES ('hold', ?)", JSON.stringify(hold));
      const k = kernel(state, MIGRATIONS);

      await k.execute(BUILD, putSession, "session");
      expect(await k.execute(BUILD, countSettings, undefined)).toBe(1);
      await expect(k.execute(BUILD, putSetting, "write")).rejects.toThrow("kopje-maintenance: upgrade-failed");
      expect(await k.execute(BUILD, countSettings, undefined)).toBe(1);
    });
  });

  const EXTRA = [...MIGRATIONS, { name: "9999_extra", sql: "CREATE TABLE extra (a);" }];
  const failAt = (target: string) => (phase: string) => {
    if (phase === target) {
      throw new Error(`injected ${phase} failure`);
    }
  };

  it.each([
    ["bookmark", "bookmark-failed", NAMES],
    ["apply", "upgrade-failed", NAMES],
    ["verify", "verify-failed", [...NAMES, "9999_extra"]],
  ])("stays readonly after a %s failure, also in a fresh kernel", async (phase, reason, recorded) => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      const k = kernel(state, EXTRA, { inject: failAt(phase) });

      expect(await upgradeAll(k)).toMatchObject({ ok: false, reason });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual(recorded);
      for (const view of [k, kernel(state, EXTRA)]) {
        expect(await view.health(BUILD)).toMatchObject({ readonly: true, hold: reason });
      }
    });
  });

  it("keeps a fresh kernel readonly and re-runs verification when the hold could not be persisted", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      await state.storage.deleteAlarm();
      // Verification throws, and so does recording the hold: only the upgrade marker is durable.
      const failing = kernel(state, EXTRA, {
        inject: (phase) => {
          failAt("verify")(phase);
          failAt("hold")(phase);
        },
      });
      // No hold is stored, so the step's error is thrown: the platform delivers the alarm again.
      await expect(upgradeAll(failing)).rejects.toThrow("injected verify failure");
      expect(await failing.health(BUILD)).toMatchObject({ readonly: true, hold: null });

      // A new isolate sees every file applied but no successful verification.
      const logs: Record<string, unknown>[] = [];
      const fresh = kernel(state, EXTRA, { log: (entry) => logs.push(entry) });
      expect(await fresh.health(BUILD)).toMatchObject({ schema: { status: "current" }, readonly: true, hold: null });
      expect(await fresh.execute(BUILD, countSettings, undefined)).toBe(0);
      await expect(fresh.execute(BUILD, putSetting, "domain")).rejects.toThrow(
        "kopje-maintenance: upgrade-in-progress",
      );
      expect(await state.storage.getAlarm()).not.toBeNull();

      // The alarm re-runs verification only, table by table, then leaves readonly.
      expect(await upgradeAll(fresh)).toMatchObject({ ok: true, applied: [] });
      expect(logs).toContainEqual(expect.objectContaining({ event: "kopje.store.upgrade.step", phase: "verify" }));
      expect(logs).not.toContainEqual(expect.objectContaining({ event: "kopje.store.upgrade.start" }));
      await fresh.execute(BUILD, putSetting, "domain");
      expect(await kernel(state, EXTRA).health(BUILD)).toMatchObject({ readonly: false });
    });
  });

  // A reference no key serves, outside anything the files below touch: only a whole-Store check finds it.
  const seedMismatch = (sql: SqlStorage) =>
    sql.exec("CREATE TABLE fk_elsewhere (name TEXT REFERENCES accounts (display_name))");
  const declared = (name: string, sql: string) => ({ name, sql, foreignKeys: "unchanged" as const });
  const DECLARED_EXTRA = [...MIGRATIONS, declared("9999_extra", "ALTER TABLE accounts ADD COLUMN extra INTEGER;")];
  const startLog = (logs: Record<string, unknown>[]) => logs.find((e) => e.event === "kopje.store.upgrade.start");

  it("skips the whole-Store foreign-key check on a fresh upgrade whose files are all declared unchanged", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS));
      seedMismatch(sql);
      const logs: Record<string, unknown>[] = [];

      expect(await upgradeAll(kernel(state, DECLARED_EXTRA, { log: (e) => logs.push(e) }))).toMatchObject({
        ok: true,
        applied: ["9999_extra"],
      });
      // The mismatch the files did not make is still there: the upgrade did not scan the Store.
      expect(() => sql.exec("PRAGMA foreign_key_check").toArray()).toThrow(/foreign key mismatch/);
      expect(startLog(logs)).toMatchObject({ foreignKeyCheck: "skipped" });
      expect(await kernel(state, DECLARED_EXTRA).health(BUILD)).toMatchObject({ readonly: false });
    });
  });

  it.each([
    [
      "an undeclared file",
      [...MIGRATIONS, { name: "9999_extra", sql: "ALTER TABLE accounts ADD COLUMN extra INTEGER;" }],
    ],
    [
      "a declared file followed by an undeclared one",
      [...DECLARED_EXTRA, { name: "9999_more", sql: "ALTER TABLE accounts ADD COLUMN more INTEGER;" }],
    ],
  ])("checks the whole Store on a fresh upgrade with %s", async (_label, migrations) => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      seedMismatch(state.storage.sql);
      const logs: Record<string, unknown>[] = [];

      const result = await upgradeAll(kernel(state, migrations, { log: (e) => logs.push(e) }));
      expect(result).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(/foreign key mismatch/),
      });
      expect(startLog(logs)).toMatchObject({ foreignKeyCheck: "store" });
      expect(await kernel(state, migrations).health(BUILD)).toMatchObject({ readonly: true, hold: "verify-failed" });
    });
  });

  it("checks the whole Store on a marker-bearing retry of declared files", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      seedMismatch(state.storage.sql);
      expect(await upgradeAll(kernel(state, DECLARED_EXTRA, { inject: failAt("apply") }))).toMatchObject({
        ok: false,
        reason: "upgrade-failed",
      });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual(NAMES);

      expect(await kernel(state, DECLARED_EXTRA).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await upgradeAll(kernel(state, DECLARED_EXTRA))).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(/foreign key mismatch/),
      });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual([...NAMES, "9999_extra"]);
    });
  });

  it("checks the whole Store when verification alone re-runs after declared files under a marker without a plan", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      expect(await upgradeAll(kernel(state, DECLARED_EXTRA))).toMatchObject({ ok: true, applied: ["9999_extra"] });
      // The marker an earlier release leaves when its verification is lost: no plan vouches for the files.
      const marker = JSON.stringify({ build: BUILD, bookmark: "b", at: 0 });
      state.storage.sql.exec("INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)", marker);
      seedMismatch(state.storage.sql);

      // Nothing is pending, and the marker means this run cannot vouch for the files applied before it.
      expect(await upgradeAll(kernel(state, DECLARED_EXTRA))).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(/foreign key mismatch/),
      });
    });
  });

  it("checks the whole Store when a new build resumes an older build's partial range of declared files", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      const range = [
        ...MIGRATIONS,
        declared("9999_a", "ALTER TABLE accounts ADD COLUMN a INTEGER;"),
        declared("9999_b", "ALTER TABLE accounts ADD COLUMN b INTEGER;"),
      ];
      let applies = 0;
      const secondApply = (phase: string) => {
        if (phase === "apply" && ++applies === 2) {
          throw new Error("injected apply failure");
        }
      };
      expect(await upgradeAll(kernel(state, range, { build: "old", inject: secondApply }))).toMatchObject({
        ok: false,
        reason: "upgrade-failed",
      });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual([...NAMES, "9999_a"]);
      seedMismatch(state.storage.sql);
      const logs: Record<string, unknown>[] = [];

      // The new build clears the older build's hold, keeps its marker and applies only 9999_b.
      expect(await upgradeAll(kernel(state, range, { build: "next", log: (e) => logs.push(e) }))).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(/foreign key mismatch/),
      });
      // The marker is kept, so no new bookmark; the plan the older build wrote vouches for nothing here.
      expect(startLog(logs)).toBeUndefined();
      const steps = logs.filter((e) => e.event === "kopje.store.upgrade.step");
      expect(steps[0]).toMatchObject({ step: "9999_b", phase: "apply", attempt: 1 });
      expect(steps.slice(1).every((e) => e.phase === "verify")).toBe(true);
      expect(steps.length).toBeGreaterThan(1);
    });
  });

  it.each(BREAK_WITNESSES)("refuses $label", async ({ fixture, breaking, detail }) => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const fixed = [...MIGRATIONS, { name: "9999_a_fixture", sql: fixture }];
      expect(await upgradeAll(kernel(state, fixed))).toMatchObject({ ok: true });
      const broken = [...fixed, { name: "9999_b_break", sql: breaking }];

      expect(await upgradeAll(kernel(state, broken))).toMatchObject({
        ok: false,
        reason: "verify-failed",
        detail: expect.stringMatching(detail),
      });
      expect(bookkeeping(state.storage.sql).map((m) => m.name)).toEqual([...NAMES, "9999_a_fixture", "9999_b_break"]);
      expect(await kernel(state, broken).health(BUILD)).toMatchObject({ readonly: true, hold: "verify-failed" });
    });
  });

  it("refuses calls from another build without leaving normal mode", async () => {
    const store = freshStore();
    await runInDurableObject(store, (_instance, state) => upgradeAll(kernel(state, MIGRATIONS)));

    const error = toStoreUnavailable(await rejectionOf(store.setupState("0.0.0-other")));
    expect(error).toBeInstanceOf(StoreUnavailableError);
    expect(error?.reason).toBe("version-mismatch");
    expect(await store.health("0.0.0-other")).toMatchObject({ versionMatch: false, readonly: false });
    expect(await store.setupState(BUILD)).toEqual({ complete: false });
  });

  it("refuses a PITR restore from another build but keeps introspection open to it", async () => {
    const store = freshStore();
    await runInDurableObject(store, (_instance, state) => upgradeAll(kernel(state, MIGRATIONS)));
    const { lastBookmark } = await store.health(BUILD);
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('marker', 'kept')");
    });

    const error = toStoreUnavailable(await rejectionOf(store.pitrToBookmark("0.0.0-other", lastBookmark!)));
    expect(error?.reason).toBe("version-mismatch");
    expect(await store.version("0.0.0-other")).toMatchObject({ build: BUILD });
    const dump = await store.dumpStart("0.0.0-other");
    expect(dump).toMatchObject({ ok: true });
    expect(await store.dumpFinish("0.0.0-other", dump.ok ? dump.cursor : null, true)).toMatchObject({ aborted: true });
    // The object was neither restarted nor rewound.
    await runInDurableObject(store, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT value FROM instance_settings WHERE name = 'marker'").toArray()).toEqual([
        { value: "kept" },
      ]);
    });
  });

  it("goes readonly without an upgrade alarm when an applied file was changed", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS));
      await state.storage.deleteAlarm();
      const edited = [{ name: "0000_initial", sql: `${MIGRATIONS[0]?.sql}\n-- edited` }, ...MIGRATIONS.slice(1)];
      const k = kernel(state, edited);

      expect(await k.health(BUILD)).toMatchObject({ schema: { status: "diverged" }, readonly: true });
      expect(await state.storage.getAlarm()).toBeNull();
      await expect(k.execute(BUILD, countSettings, undefined)).rejects.toThrow("schema-diverged");
    });
  });
});

describe("0021_directory", () => {
  const NAME = "0021_directory";
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // The file's statements, a trigger's body kept whole.
  function statements(): string[] {
    const out: string[] = [];
    let current = "";
    for (const line of (MIGRATIONS.find((m) => m.name === NAME)?.sql ?? "").split("\n")) {
      if (line.startsWith("--") || line.trim() === "") {
        continue;
      }
      current += `${line}\n`;
      if (current.startsWith("CREATE TRIGGER") ? /^END;$/.test(line) : line.endsWith(";")) {
        out.push(current);
        current = "";
      }
    }
    return out;
  }

  // `accounts` remote accounts, each with `statuses` statuses: public, then private, unlisted and direct in turn, the
  // newest direct when there are four or more; and one account without statuses.
  function seed(sql: SqlStorage, accounts: number, statuses: number): void {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain)
			SELECT CAST(100000000000000000 + i AS TEXT), 'https://remote.example/users/u' || i, 'u' || i, 'remote.example'
			FROM n`,
      accounts + 1,
    );
    sql.exec(
      `WITH RECURSIVE a(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM a WHERE i < ?1),
				n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(200000000000000000 + a.i * 1000 + n.i AS TEXT), 'https://remote.example/o/' || a.i || '/' || n.i,
				CAST(100000000000000000 + a.i AS TEXT),
				CASE WHEN n.i = 0 THEN 'public' WHEN n.i % 3 = 1 THEN 'private' WHEN n.i % 3 = 2 THEN 'unlisted' ELSE 'direct' END,
				'2026-10-01T00:00:00.000Z'
			FROM a CROSS JOIN n`,
      accounts,
      statuses,
    );
  }

  it(`upgrades a Store with ${NAME}: each account's newest public, unlisted or private status, kept by triggers`, async () => {
    const at = NAMES.indexOf(NAME);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      for (const n of [1, 2, 3]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, 'remote.example')",
          id(n),
          `https://remote.example/users/u${n}`,
          `u${n}`,
        );
      }
      const status = (n: number, author: number, visibility: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					VALUES (?, ?, ?, ?, '2026-10-01T00:00:00.000Z')`,
          id(1000 + n),
          `https://remote.example/o/${n}`,
          id(author),
          visibility,
        );
      status(1, 1, "public");
      status(2, 1, "unlisted");
      status(3, 1, "direct");
      status(4, 2, "limited");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const last = () =>
        sql
          .exec<{ id: string; last: string | null }>("SELECT id, last_status_id AS last FROM accounts ORDER BY id")
          .toArray();
      expect(last()).toEqual([
        { id: id(1), last: id(1002) },
        { id: id(2), last: null },
        { id: id(3), last: null },
      ]);
      // A newer status raises it, a direct one does not; an older one stored late does not lower it.
      status(5, 2, "private");
      status(6, 2, "direct");
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				VALUES (?, 'https://remote.example/o/old', ?, 'public', '2026-10-01T00:00:00.000Z')`,
        id(900),
        id(2),
      );
      expect(last()[1]).toEqual({ id: id(2), last: id(1005) });
      // Deleting or hiding the newest moves it back; deleting an older one changes nothing.
      sql.exec("DELETE FROM statuses WHERE id = ?", id(1002));
      expect(last()[0]).toEqual({ id: id(1), last: id(1001) });
      sql.exec("UPDATE statuses SET visibility = 'direct' WHERE id = ?", id(1005));
      expect(last()[1]).toEqual({ id: id(2), last: id(900) });
      sql.exec("DELETE FROM statuses WHERE id = ?", id(900));
      expect(last()[1]).toEqual({ id: id(2), last: null });
      status(7, 3, "public");
      sql.exec("DELETE FROM statuses WHERE id = ?", id(1003));
      expect(last()[0]).toEqual({ id: id(1), last: id(1001) });
      // A status moved to another account (none does; the trigger covers it) leaves the first and joins the second.
      sql.exec("UPDATE statuses SET account_id = ? WHERE id = ?", id(1), id(1007));
      expect(last()).toEqual([
        { id: id(1), last: id(1007) },
        { id: id(2), last: null },
        { id: id(3), last: null },
      ]);
    });
  });

  it("counts the visibilities the policy names, in the order of statuses_feed", () => {
    const migration = MIGRATIONS.find((m) => m.name === NAME)!;
    expect(migration.sql).toContain(`s.visibility IN ${REACHES_FOLLOWERS_SQL}`);
    expect(migration.sql).toContain(`NEW.visibility IN ${REACHES_FOLLOWERS_SQL}`);
    expect(migration.sql).toContain(`OLD.visibility IN ${REACHES_FOLLOWERS_SQL}`);
    expect(migration.sql).not.toMatch(/visibility IN \((?!'public', 'unlisted', 'private'\))/);
  });

  it("reads each account a bounded number of times, however many statuses each has", async () => {
    const at = NAMES.indexOf(NAME);
    const measure = async (accounts: number, statusesEach: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, accounts, statusesEach);
        let read = 0;
        for (const statement of statements()) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        // Not vacuous: the newest status that is not direct is each account's, and the last account has none.
        const wrong = sql
          .exec<{ n: number }>(
            `SELECT count(*) AS n FROM accounts a WHERE last_status_id IS NOT (SELECT max(s.id) FROM statuses s
							WHERE s.account_id = a.id AND s.visibility <> 'direct')`,
          )
          .one().n;
        expect(wrong).toBe(0);
        expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM accounts WHERE last_status_id IS NULL").one().n).toBe(
          1,
        );
        return read;
      });
    };
    const few = await measure(1000, 4);
    const long = await measure(1000, 40);
    const many = await measure(10_000, 4);
    // Each account: its row for the column, one seek of its newest status, and a pass per index.
    expect(long).toBeLessThanOrEqual(few + 10);
    expect(many - few).toBeLessThanOrEqual(10 * (10_000 - 1000));
  }, 120_000);
});

describe("0023_notification_clears", () => {
  it("adds empty tables of clears and dismissals that go with their local account, and leaves stored notifications shown", async () => {
    const at = NAMES.indexOf("0023_notification_clears");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      const bob = "100000000000000002";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
        bob,
      );
      sql.exec(
        "INSERT INTO notifications (account_id, type, from_account_id, group_key) VALUES (?, 'follow', ?, 'follow-1')",
        alice,
        bob,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0023_notification_clears"],
      });
      for (const table of ["notification_clears", "notification_dismissals"]) {
        expect([table, sql.exec(`SELECT count(*) AS n FROM ${table}`).one()]).toEqual([table, { n: 0 }]);
      }
      expect(sql.exec("SELECT type FROM notifications").toArray()).toEqual([{ type: "follow" }]);
      // Only a local account clears or dismisses, one clear each and one dismissal per group.
      expect(() => sql.exec("INSERT INTO notification_clears (account_id, max_id) VALUES (?, 1)", bob)).toThrow(
        /FOREIGN KEY/,
      );
      sql.exec("INSERT INTO notification_clears (account_id, max_id) VALUES (?, 1)", alice);
      expect(() => sql.exec("INSERT INTO notification_clears (account_id, max_id) VALUES (?, 2)", alice)).toThrow(
        /UNIQUE|PRIMARY KEY/,
      );
      sql.exec("INSERT INTO notification_dismissals (account_id, group_key, max_id) VALUES (?, 'follow-1', 1)", alice);
      expect(() =>
        sql.exec(
          "INSERT INTO notification_dismissals (account_id, group_key, max_id) VALUES (?, 'follow-1', 2)",
          alice,
        ),
      ).toThrow(/UNIQUE|PRIMARY KEY/);
      sql.exec("DELETE FROM notifications");
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", alice);
      for (const table of ["notification_clears", "notification_dismissals"]) {
        expect([table, sql.exec(`SELECT count(*) AS n FROM ${table}`).one()]).toEqual([table, { n: 0 }]);
      }
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
});

describe("0024_attribution_domains", () => {
  it("gives every local account an empty list of attribution domains, and refuses a value that is not a JSON array", async () => {
    const at = NAMES.indexOf("0024_attribution_domains");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0024_attribution_domains"],
      });
      expect(sql.exec("SELECT account_id, attribution_domains FROM local_accounts").toArray()).toEqual([
        { account_id: alice, attribution_domains: "[]" },
      ]);
      for (const bad of ["not json", "{}", '"writer.example"']) {
        expect(() => sql.exec("UPDATE local_accounts SET attribution_domains = ?", bad)).toThrow(
          /CHECK constraint failed/,
        );
      }
      sql.exec("UPDATE local_accounts SET attribution_domains = ?", '["writer.example"]');
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
});

describe("0025_remote_collections", () => {
  const NAME = "0025_remote_collections";
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // The file's statements (it has no trigger).
  function statements(): string[] {
    const out: string[] = [];
    let current = "";
    for (const line of (MIGRATIONS.find((m) => m.name === NAME)?.sql ?? "").split("\n")) {
      if (line.startsWith("--") || line.trim() === "") {
        continue;
      }
      current += `${line}\n`;
      if (line.endsWith(";")) {
        out.push(current);
        current = "";
      }
    }
    return out;
  }

  it(`upgrades a Store with ${NAME}: local pins and featured hashtags kept, and any account's taken from now on`, async () => {
    const at = NAMES.indexOf(NAME);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const [alice, bob] = [id(1), id(2)];
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, hide_collections) VALUES (?, 'a@example.com', X'00', X'00', 'k', 1)",
        alice,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
        bob,
      );
      for (const [n, author] of [
        [11, alice],
        [12, alice],
        [21, bob],
      ] as const) {
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, 'public', '2026-10-01T00:00:00.000Z')",
          id(n),
          `https://example/o/${n}`,
          author,
        );
      }
      sql.exec(
        "INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?1, ?2, '2026-10-01T00:00:00.000Z'), (?1, ?3, '2026-10-02T00:00:00.000Z')",
        alice,
        id(11),
        id(12),
      );
      sql.exec(
        `INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count, last_status_at, created_at)
				VALUES (?, ?, 'cats', 'Cats', 2, '2026-10-01T00:00:00.000Z', '2026-10-03T00:00:00.000Z')`,
        id(31),
        alice,
      );
      // A remote account's rows were refused before.
      expect(() => sql.exec("INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)", bob, id(21))).toThrow(
        /FOREIGN KEY/,
      );
      const pins = () => sql.exec("SELECT account_id, status_id, created_at FROM status_pins ORDER BY 1, 2").toArray();
      const featured = () => sql.exec("SELECT * FROM featured_tags ORDER BY id").toArray();
      const [pinsBefore, featuredBefore] = [pins(), featured()];

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(pins()).toEqual(pinsBefore);
      expect(featured()).toEqual(featuredBefore);
      expect(
        sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'status_pins' AND sql IS NOT NULL")
          .toArray(),
      ).toEqual([{ name: "status_pins_status" }]);
      expect(sql.exec("SELECT id, hide_collections FROM accounts ORDER BY id").toArray()).toEqual([
        { id: alice, hide_collections: null },
        { id: bob, hide_collections: null },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM collection_syncs").one()).toEqual({ n: 0 });

      // Now a remote account pins, features, hides and waits for a sync; an unknown account still cannot.
      sql.exec("INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)", bob, id(21));
      sql.exec(
        "INSERT INTO featured_tags (id, account_id, name, display_name) VALUES (?, ?, 'dogs', 'Dogs')",
        id(32),
        bob,
      );
      sql.exec("UPDATE accounts SET hide_collections = 1 WHERE id = ?", bob);
      // The column has no constraint, so adding it checked no stored account (SQLite validates existing rows against
      // a CHECK, NOT NULL or foreign key of an added column).
      const column = sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'")
        .one()
        .sql.match(/hide_collections[^,)]*/)?.[0];
      expect(column).toBe("hide_collections INTEGER");
      sql.exec("INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 1)", bob);
      expect(() => sql.exec("INSERT INTO status_pins (account_id, status_id) VALUES (?, ?)", id(9), id(21))).toThrow(
        /FOREIGN KEY/,
      );
      expect(() => sql.exec("INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 1)", id(9))).toThrow(
        /FOREIGN KEY/,
      );
      expect(() =>
        sql.exec(
          "INSERT INTO featured_tags (id, account_id, name, display_name) VALUES (?, ?, 'dogs', 'x')",
          id(33),
          bob,
        ),
      ).toThrow(/UNIQUE/);
      // They go with their status and their account.
      sql.exec("DELETE FROM statuses WHERE id = ?", id(11));
      expect(pins()).toEqual([pinsBefore[1], expect.objectContaining({ account_id: bob, status_id: id(21) })]);
      sql.exec("DELETE FROM accounts WHERE id = ?", bob);
      expect(pins()).toEqual([pinsBefore[1]]);
      expect(featured()).toEqual(featuredBefore);
      expect(sql.exec("SELECT count(*) AS n FROM collection_syncs").one()).toEqual({ n: 0 });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("reads each pin and featured hashtag a bounded number of times, and nothing remote", async () => {
    const at = NAMES.indexOf(NAME);
    // `locals` local accounts with `each` pins and featured hashtags each, and `remotes` remote accounts, each with a
    // stored document of about 2 KB and ten statuses.
    const measure = async (locals: number, each: number, remotes: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain)
					SELECT CAST(100000000000000000 + i AS TEXT), 'https://kopje.test/ap/users/u' || i, 'u' || i, NULL FROM n`,
          locals,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
					SELECT id, username || '@example.com', X'00', X'00', 'k' FROM accounts`,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain, raw)
					SELECT CAST(300000000000000000 + i AS TEXT), 'https://remote.example/users/r' || i, 'r' || i, 'remote.example',
						json_object('summary', hex(randomblob(1000)))
					FROM n`,
          remotes,
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(CAST(a.id AS INTEGER) + 100000000000000000 + n.i * 1000000 AS TEXT), a.uri || '/s/' || n.i, a.id,
						'public', '2026-10-01T00:00:00.000Z'
					FROM accounts a CROSS JOIN n WHERE a.domain IS NOT NULL OR n.i < ?2`,
          Math.max(each, 10),
          each,
        );
        sql.exec(
          `INSERT INTO status_pins (account_id, status_id)
					SELECT s.account_id, s.id FROM statuses s JOIN local_accounts l ON l.account_id = s.account_id`,
        );
        sql.exec(
          `INSERT INTO featured_tags (id, account_id, name, display_name)
					SELECT CAST(CAST(s.id AS INTEGER) + 100000000000000000 AS TEXT), s.account_id, 't' || s.id, 't' || s.id
					FROM statuses s JOIN local_accounts l ON l.account_id = s.account_id`,
        );
        let read = 0;
        for (const statement of statements()) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        // Not vacuous: every row was copied.
        expect(
          sql.exec("SELECT (SELECT count(*) FROM status_pins) + (SELECT count(*) FROM featured_tags) AS n").one(),
        ).toEqual({ n: 2 * locals * each });
        return read;
      });
    };
    const few = await measure(100, 5, 0);
    const remote = await measure(100, 5, 5000);
    const locals = await measure(1000, 5, 0);
    const each = await measure(100, 50, 0);
    // The remote accounts and their statuses are not read; each pin and featured hashtag a few times.
    expect(remote).toBeLessThanOrEqual(few + 10);
    expect(locals - few).toBeLessThanOrEqual(4 * 2 * (1000 - 100) * 5);
    expect(each - few).toBeLessThanOrEqual(4 * 2 * 100 * (50 - 5));
  }, 120_000);
});

describe("0026_streaming", () => {
  it("records an unfiltered notification for a recipient with a subscription, and stops at the span", async () => {
    const at = NAMES.indexOf("0026_streaming");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const [alice, bob] = ["100000000000000001", "100000000000000002"];
      for (const [id, name] of [
        [alice, "alice"],
        [bob, "bob"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id,
          `https://kopje.test/ap/users/${name}`,
          name,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
          id,
          `${name}@example.com`,
        );
      }
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", alice, bob);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0026_streaming"],
      });
      // Nothing is journaled for what was written before, nor without a subscription.
      expect(sql.exec("SELECT count(*) AS n FROM stream_events").one().n).toBe(0);
      expect(sql.exec("SELECT event_id, account_id FROM stream_cursor").toArray()).toEqual([
        { event_id: 0, account_id: null },
      ]);
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", bob, alice);
      expect(sql.exec("SELECT count(*) AS n FROM stream_events").one().n).toBe(0);
      sql.exec("INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", alice);
      // Filtered, then unfiltered: only the second is journaled, and another account's never.
      sql.exec(
        "INSERT INTO notifications (account_id, type, from_account_id, filtered) VALUES (?, 'mention', ?, 1)",
        alice,
        bob,
      );
      const id = sql
        .exec<{ id: number }>(
          "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'favourite', ?) RETURNING id",
          alice,
          bob,
        )
        .one().id;
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'reblog', ?)", bob, alice);
      expect(sql.exec("SELECT kind, subject FROM stream_events").toArray()).toEqual([
        { kind: "notification", subject: String(id) },
      ]);
      // Once the journal spans 4,096 ids, nothing more is recorded.
      sql.exec(
        "INSERT INTO stream_events (id, kind, subject, created_at) SELECT max(id) + 4095, 'notification', '0', '2026-10-12T00:00:00.000Z' FROM stream_events",
      );
      sql.exec(
        "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow_request', ?)",
        alice,
        bob,
      );
      expect(sql.exec("SELECT count(*) AS n FROM stream_events").one().n).toBe(3);
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'poll', ?)", alice, bob);
      expect(sql.exec("SELECT count(*) AS n FROM stream_events").one().n).toBe(3);
      expect(() => sql.exec("INSERT INTO stream_cursor (id, event_id) VALUES (2, 0)")).toThrow(
        /CHECK constraint failed/,
      );
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
});

describe("0028_streaming_home", () => {
  it("journals statuses and edits while some account listens, stops at the span, and keeps captures with their event", async () => {
    const at = NAMES.indexOf("0028_streaming_home");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'alice@example.com', X'00', X'00', 'k')",
        alice,
      );
      // A position mid-event and a registry row, as a Store running 0026 may hold them.
      sql.exec("UPDATE stream_cursor SET event_id = 7, account_id = ?", alice);
      sql.exec(
        "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user:notification', 1)",
        alice,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0028_streaming_home"],
      });
      expect(sql.exec("SELECT event_id, subject, account_id FROM stream_cursor").toArray()).toEqual([
        { event_id: 7, subject: 0, account_id: alice },
      ]);
      const status = (id: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?, ?, ?, 'public', '<p>x</p>', '2026-10-12T00:00:00.000Z')`,
          id,
          `https://kopje.test/ap/o/${id}`,
          alice,
        );
      const edit = (id: string, editedAt: string | null) =>
        sql.exec("UPDATE statuses SET edited_at = ? WHERE id = ?", editedAt, id);
      const journal = () => sql.exec("SELECT kind, subject FROM stream_events ORDER BY id").toArray();
      // Only `user:notification`: an edit is journaled (the mention reference), an insert is not.
      status("200000000000000001");
      edit("200000000000000001", "2026-10-12T01:00:00.000Z");
      expect(journal()).toEqual([{ kind: "edit", subject: "200000000000000001" }]);
      sql.exec("DELETE FROM stream_events");
      // With `user`: both; an update that leaves edited_at as it was, or clears it, is no edit.
      sql.exec("INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", alice);
      status("200000000000000002");
      edit("200000000000000002", "2026-10-12T01:00:00.000Z");
      edit("200000000000000002", "2026-10-12T01:00:00.000Z");
      sql.exec("UPDATE statuses SET content = '<p>y</p>' WHERE id = '200000000000000002'");
      edit("200000000000000002", null);
      expect(journal()).toEqual([
        { kind: "status", subject: "200000000000000002" },
        { kind: "edit", subject: "200000000000000002" },
      ]);
      // A capture names its journal row by id only: the row's delete leaves it to streamPrune.
      const event = sql
        .exec<{ id: number }>(
          "INSERT INTO stream_events (kind, subject, created_at) VALUES ('delete', '200000000000000002', '2026-10-12T00:00:00.000Z') RETURNING id",
        )
        .one().id;
      sql.exec(
        "INSERT INTO stream_delete_viewers (event_id, account_id, lists, boosts) VALUES (?, ?, '[]', '[]')",
        event,
        alice,
      );
      sql.exec("DELETE FROM stream_events WHERE id = ?", event);
      expect(sql.exec("SELECT count(*) AS n FROM stream_delete_viewers").one().n).toBe(1);
      sql.exec("DELETE FROM stream_delete_viewers");
      // Once the journal spans 4,096 ids, nothing more is recorded.
      sql.exec(
        "INSERT INTO stream_events (id, kind, subject, created_at) SELECT max(id) + 4095, 'status', '0', '2026-10-12T00:00:00.000Z' FROM stream_events",
      );
      const before = journal().length;
      status("200000000000000003");
      edit("200000000000000003", "2026-10-12T01:00:00.000Z");
      expect(journal()).toHaveLength(before);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
});

describe("0029_admin_reports", () => {
  const at = NAMES.indexOf("0029_admin_reports");
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // Two local accounts, a remote one, and `reports` reports of the remote one by the first; `others` more remote
  // accounts, each with a status and a follow of the first local account.
  function seed(sql: SqlStorage, reports: number, others = 0) {
    for (const n of [1, 2]) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
        id(n),
        `https://kopje.test/ap/users/u${n}`,
        `u${n}`,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
        id(n),
        `u${n}@example.com`,
      );
    }
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/r', 'r', 'remote.example')",
      id(3),
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO reports (account_id, target_account_id, uri, created_at)
			SELECT ?2, ?3, 'https://kopje.test/actor#reports/' || i, '2026-10-12T00:00:00.000Z' FROM n`,
      reports,
      id(1),
      id(3),
    );
    if (others > 0) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO accounts (id, uri, username, domain) SELECT CAST(200000000000000000 + i AS TEXT),
					'https://other.example/users/o' || i, 'o' || i, 'other.example' FROM n`,
        others,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT CAST(CAST(id AS INTEGER) + 100000000000000000 AS TEXT), uri || '/s', id, 'public', '', '2026-10-01T00:00:00.000Z'
				FROM accounts WHERE domain = 'other.example'`,
      );
      sql.exec(
        "INSERT INTO follows (account_id, target_account_id, state) SELECT id, ?, 'accepted' FROM accounts WHERE domain = 'other.example'",
        id(1),
      );
    }
  }

  it("adds the moderation columns, empty, the state indexes in place of the old ones, and the moderation log", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 3);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0029_admin_reports"],
      });
      expect(
        sql
          .exec(
            "SELECT action_taken_at, action_taken_by_account_id, assigned_account_id, updated_at FROM reports GROUP BY 1, 2, 3, 4",
          )
          .toArray(),
      ).toEqual([
        { action_taken_at: null, action_taken_by_account_id: null, assigned_account_id: null, updated_at: null },
      ]);
      const indexes = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'reports' AND sql IS NOT NULL ORDER BY name",
        )
        .toArray()
        .map((row) => row.name);
      expect(indexes).toEqual([
        "reports_account_state",
        "reports_action_taken_by",
        "reports_assigned",
        "reports_state",
        "reports_target_state",
      ]);
      // The admin's account goes to NULL if it ever went; the reporter's reports go with the reporter.
      sql.exec(
        "UPDATE reports SET action_taken_at = '2026-10-13T00:00:00.000Z', action_taken_by_account_id = ?1, assigned_account_id = ?1",
        id(2),
      );
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", id(2));
      expect(
        sql.exec("SELECT DISTINCT action_taken_by_account_id, assigned_account_id FROM reports").toArray(),
      ).toEqual([{ action_taken_by_account_id: null, assigned_account_id: null }]);
      expect(() => sql.exec("UPDATE reports SET assigned_account_id = ?", id(3))).toThrow(
        /FOREIGN KEY constraint failed/,
      );
      // The log: an actor of two kinds, JSON detail, no foreign key.
      sql.exec(
        "INSERT INTO admin_actions (actor, account_id, action, target_type, target_id, created_at) VALUES ('oauth', ?, 'resolve', 'Report', '1', '2026-10-13T00:00:00.000Z')",
        id(9),
      );
      expect(() =>
        sql.exec(
          "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('nobody', 'x', 'Report', '1', 'x')",
        ),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO admin_actions (actor, action, target_type, target_id, detail, created_at) VALUES ('access', 'x', 'Report', '1', '{', 'x')",
        ),
      ).toThrow(/CHECK constraint failed/);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", id(1));
      expect(sql.exec("SELECT count(*) AS n FROM reports").one().n).toBe(0);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("reads each report a bounded number of times, and no account, status or follow", async () => {
    const statements = (MIGRATIONS[at]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (reports: number, others: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, reports, others);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const few = await measure(1000, 0);
    const crowded = await measure(1000, 10_000);
    const many = await measure(10_000, 0);
    // Each of the five index builds reads the reports a bounded number of times; the accounts, statuses and follows
    // are not read.
    expect(crowded).toBeLessThanOrEqual(few + 10);
    expect(many - few).toBeLessThanOrEqual(10 * (10_000 - 1000));
  }, 120_000);
});

describe("0030_admin_accounts", () => {
  const at = NAMES.indexOf("0030_admin_accounts");

  // `accounts` remote accounts with display names, `follows` follows of each, and `statuses` statuses among them.
  function seed(sql: SqlStorage, accounts: number, follows = 0, statuses = 0) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO accounts (id, uri, username, domain, display_name) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://remote.example/users/u' || i, 'u' || i, 'remote.example', 'Name ' || i FROM n`,
      accounts,
    );
    // Each account follows the next `follows` accounts.
    for (let k = 1; k <= follows; k++) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO follows (account_id, target_account_id, state) SELECT CAST(100000000000000000 + i AS TEXT),
					CAST(100000000000000000 + (i + CAST(?2 AS INTEGER)) % CAST(?1 AS INTEGER) AS TEXT), 'accepted' FROM n`,
        accounts,
        k,
      );
    }
    if (statuses > 0) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT CAST(300000000000000000 + i AS TEXT), 'https://remote.example/s/' || i,
					CAST(100000000000000000 + i % CAST(?2 AS INTEGER) AS TEXT), 'public', '', '2026-10-01T00:00:00.000Z' FROM n`,
        statuses,
        accounts,
      );
    }
  }

  it("indexes the lowercased display names, which a prefix range reads in order", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 3);
      sql.exec("UPDATE accounts SET display_name = 'ALICE' WHERE username = 'u1'");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0030_admin_accounts"],
      });
      const query =
        "SELECT username FROM accounts INDEXED BY accounts_display_name WHERE lower(display_name) >= 'al' AND lower(display_name) < 'am'";
      expect(sql.exec(query).toArray()).toEqual([{ username: "u1" }]);
      expect(
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail),
      ).toEqual([expect.stringContaining("USING INDEX accounts_display_name")]);
    });
  });

  it("reads each account a bounded number of times, and no follow or status", async () => {
    const statements = (MIGRATIONS[at]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (accounts: number, follows: number, statuses: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, accounts, follows, statuses);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const few = await measure(1000, 0, 0);
    const crowded = await measure(1000, 30, 20_000);
    const many = await measure(10_000, 0, 0);
    // The index build reads the accounts a bounded number of times; the follows and statuses are not read.
    expect(crowded).toBeLessThanOrEqual(few + 10);
    expect(many - few).toBeLessThanOrEqual(3 * (10_000 - 1000));
    expect(many).toBeGreaterThan(few);
  }, 120_000);
});

describe("0031_admin_accounts_available", () => {
  const at = NAMES.indexOf("0031_admin_accounts_available");

  // `accounts` remote accounts, every `deleted`-th of them with its deletion started, and `follows` follows of each.
  function seed(sql: SqlStorage, accounts: number, follows = 0, deleted = 0) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO accounts (id, uri, username, domain, deleted_at) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://remote.example/users/u' || i, 'u' || i, 'remote.example',
				CASE WHEN ?2 > 0 AND i % CAST(?2 AS INTEGER) = 0 THEN '2026-10-01T00:00:00.000Z' END FROM n`,
      accounts,
      deleted,
    );
    for (let k = 1; k <= follows; k++) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO follows (account_id, target_account_id, state) SELECT CAST(100000000000000000 + i AS TEXT),
					CAST(100000000000000000 + (i + CAST(?2 AS INTEGER)) % CAST(?1 AS INTEGER) AS TEXT), 'accepted' FROM n`,
        accounts,
        k,
      );
    }
  }

  it("indexes by id the accounts whose deletion has not started, which an active walk reads in order", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 6, 0, 2);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0031_admin_accounts_available"],
      });
      const query =
        "SELECT username FROM accounts INDEXED BY accounts_available WHERE deleted_at IS NULL ORDER BY id DESC";
      expect(sql.exec(query).toArray()).toEqual([{ username: "u5" }, { username: "u3" }, { username: "u1" }]);
      expect(
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail),
      ).toEqual([expect.stringContaining("USING INDEX accounts_available")]);
    });
  });

  it("reads each account a bounded number of times, and no follow", async () => {
    const statements = (MIGRATIONS[at]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (accounts: number, follows: number, deleted: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, accounts, follows, deleted);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const few = await measure(1000, 0, 0);
    const crowded = await measure(1000, 30, 2);
    const many = await measure(10_000, 0, 0);
    // The index build reads the accounts a bounded number of times, deleted or not; the follows are not read.
    expect(crowded).toBeLessThanOrEqual(few + 10);
    expect(many - few).toBeLessThanOrEqual(3 * (10_000 - 1000));
    expect(many).toBeGreaterThan(few);
  }, 120_000);
});

describe("0032_streaming_lists", () => {
  const at = NAMES.indexOf("0032_streaming_lists");
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // A local account with `conversations` conversations (each holding one status of its own), and `others` remote
  // statuses nobody's conversation holds.
  function seed(sql: SqlStorage, conversations: number, others = 0) {
    sql.exec(
      "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
      id(1),
    );
    sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'alice@example.com', X'00', X'00', 'k')",
      id(1),
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, ?2, 'direct', '', '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      conversations + others,
      id(1),
    );
    sql.exec(
      `INSERT INTO conversations (account_id, thread, participants, last_status_id, unread)
			SELECT account_id, thread, '[]', id, 0 FROM statuses ORDER BY id LIMIT ?`,
      conversations,
    );
    sql.exec(
      "INSERT INTO conversation_statuses (conversation_id, status_id) SELECT id, last_status_id FROM conversations",
    );
  }

  it("journals statuses for list listeners, and moves a mark with each conversation write the trigger makes", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 1);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0032_streaming_lists"],
      });
      expect(sql.exec("SELECT stream_seq FROM conversations").toArray()).toEqual([{ stream_seq: 0 }]);
      const journal = () => sql.exec("SELECT kind, subject FROM stream_events ORDER BY id").toArray();
      const status = (n: number) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?, ?, ?, 'public', '<p>x</p>', '2026-10-12T00:00:00.000Z')`,
          id(300 + n),
          `https://kopje.test/ap/o/s${n}`,
          id(1),
        );
      // Nobody listens: nothing; a list alone arms both triggers.
      status(1);
      expect(journal()).toEqual([]);
      sql.exec(
        "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'list:100000000000000009', 1)",
        id(1),
      );
      status(2);
      sql.exec("UPDATE statuses SET edited_at = '2026-10-12T01:00:00.000Z' WHERE id = ?", id(302));
      expect(journal()).toEqual([
        { kind: "status", subject: id(302) },
        { kind: "edit", subject: id(302) },
      ]);
      // The conversation gains a newer status, then loses it: without a mark, stream_seq stays; with one, the
      // removal takes the next value.
      const conversation = sql.exec<{ id: number }>("SELECT id FROM conversations").one().id;
      sql.exec("UPDATE conversations SET last_status_id = ? WHERE id = ?", id(302), conversation);
      sql.exec("INSERT INTO conversation_statuses (conversation_id, status_id) VALUES (?, ?)", conversation, id(302));
      sql.exec("DELETE FROM conversation_statuses WHERE status_id = ?", id(302));
      expect(sql.exec("SELECT last_status_id, stream_seq FROM conversations").toArray()).toEqual([
        { last_status_id: "200000000000000001", stream_seq: 0 },
      ]);
      sql.exec("INSERT INTO stream_conversation_marks (account_id, seq) VALUES (?, 7)", id(1));
      sql.exec("UPDATE conversations SET last_status_id = ? WHERE id = ?", id(302), conversation);
      sql.exec("INSERT INTO conversation_statuses (conversation_id, status_id) VALUES (?, ?)", conversation, id(302));
      sql.exec("DELETE FROM conversation_statuses WHERE status_id = ?", id(302));
      expect(sql.exec("SELECT last_status_id, stream_seq FROM conversations").toArray()).toEqual([
        { last_status_id: "200000000000000001", stream_seq: 8 },
      ]);
      // The last link's delete deletes the conversation and leaves the mark where it was.
      sql.exec("DELETE FROM conversation_statuses");
      expect(sql.exec("SELECT count(*) AS n FROM conversations").one().n).toBe(0);
      expect(sql.exec("SELECT seq FROM stream_conversation_marks").toArray()).toEqual([{ seq: 8 }]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("reads each conversation a bounded number of times, and no status", async () => {
    // The file's statements: a trigger's body holds statements of its own, and ends at END.
    const statements: string[] = [];
    let statement = "";
    for (const line of (MIGRATIONS[at]?.sql ?? "").split("\n").filter((line) => !line.startsWith("--"))) {
      statement += `${line}\n`;
      const trigger = /^\s*CREATE TRIGGER/i.test(statement);
      if (trigger ? /^END;\s*$/.test(line) : /;\s*$/.test(line)) {
        statements.push(statement);
        statement = "";
      }
    }
    expect(statements).toHaveLength(18);
    const measure = async (conversations: number, others: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, conversations, others);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM conversations").one().n).toBe(conversations);
        return read;
      });
    };
    const few = await measure(1000, 0);
    const crowded = await measure(1000, 10_000);
    const many = await measure(10_000, 0);
    // The index reads the conversations once; the statuses and their links are not read.
    expect(crowded).toBeLessThanOrEqual(few + 10);
    expect(many - few).toBeLessThanOrEqual(3 * (10_000 - 1000));
  }, 120_000);
});

describe("0033_quotes", () => {
  const NAME = "0033_quotes";
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // The file's statements, a trigger whole (its body holds semicolons of its own).
  function statements(): string[] {
    const out: string[] = [];
    let current = "";
    for (const line of (MIGRATIONS.find((m) => m.name === NAME)?.sql ?? "").split("\n")) {
      if (line.startsWith("--") || line.trim() === "") {
        continue;
      }
      current += `${line}\n`;
      if (current.startsWith("CREATE TRIGGER") ? line === "END;" : line.endsWith(";")) {
        out.push(current);
        current = "";
      }
    }
    return out;
  }

  it(`upgrades a Store with ${NAME}: stored statuses count no quote, and quotes keep their rules`, async () => {
    const at = NAMES.indexOf(NAME);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
        id(1),
      );
      for (const n of [11, 12, 13]) {
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, 'public', '2026-10-01T00:00:00.000Z')",
          id(n),
          `https://remote.example/users/bob/statuses/${n}`,
          id(1),
        );
      }
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT DISTINCT quotes_count FROM statuses").toArray()).toEqual([{ quotes_count: 0 }]);
      const quote = (status: number, state_: string, quoted: number | null) =>
        sql.exec(
          `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
					VALUES (?, 'https://remote.example/users/bob/statuses/13', ?, ?, ?, '2026-10-12T00:00:00.000Z')`,
          id(status),
          quoted === null ? null : id(quoted),
          quoted === null ? null : id(1),
          state_,
        );
      const count = () => sql.exec("SELECT quotes_count AS n FROM statuses WHERE id = ?", id(13)).one().n;
      // The count follows accepted quotes, by deltas.
      quote(11, "accepted", 13);
      quote(12, "pending", 13);
      expect(count()).toBe(1);
      sql.exec("UPDATE quotes SET state = 'accepted' WHERE status_id = ?", id(12));
      expect(count()).toBe(2);
      sql.exec("UPDATE quotes SET state = 'revoked' WHERE status_id = ?", id(11));
      expect(count()).toBe(1);
      sql.exec("DELETE FROM quotes WHERE status_id = ?", id(12));
      expect(count()).toBe(0);
      // An accepted quote needs its quoted status, its author goes with it, and work is only for a live quote.
      expect(() => quote(12, "accepted", null)).toThrow(/CHECK constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, state, updated_at) VALUES (?, 'x', ?, 'pending', 'x')",
          id(12),
          id(13),
        ),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO quotes (status_id, quoted_uri, state, verify_after, updated_at) VALUES (?, NULL, 'deleted', 1, 'x')",
          id(12),
        ),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO quotes (status_id, quoted_uri, state, updated_at) VALUES (?, NULL, 'pending', 'x')",
          id(12),
        ),
      ).toThrow(/CHECK constraint failed/);
      sql.exec(
        "INSERT INTO quotes (status_id, quoted_uri, state, updated_at) VALUES (?, NULL, 'deleted', 'x')",
        id(12),
      );
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("reads no stored status, however many there are", async () => {
    const at = NAMES.indexOf(NAME);
    const measure = async (statuses: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
          id(1),
        );
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.example/users/bob/statuses/' || i, ?2, 'public',
						hex(randomblob(500)), '2026-10-01T00:00:00.000Z'
					FROM n`,
          statuses,
          id(1),
        );
        let read = 0;
        for (const statement of statements()) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        // Not vacuous: the column is there for every status.
        expect(sql.exec("SELECT count(*) AS n FROM statuses WHERE quotes_count = 0").one()).toEqual({ n: statuses });
        return read;
      });
    };
    const few = await measure(100);
    const many = await measure(10_000);
    expect(statements().length).toBeGreaterThan(5);
    expect(many).toBeLessThanOrEqual(few + 10);
  }, 120_000);
});

describe("0036_quotes_list", () => {
  const NAME = "0036_quotes_list";
  const at = NAMES.indexOf(NAME);
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // `statuses` public statuses of one remote account, the first of them quoted by the next `quotes`, one in four of
  // those accepted.
  function seed(sql: SqlStorage, statuses: number, quotes: number): void {
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.example/users/bob', 'bob', 'remote.example')",
      id(0),
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.example/users/bob/statuses/' || i, ?2, 'public',
				hex(randomblob(200)), '2026-10-01T00:00:00.000Z'
			FROM n`,
      statuses,
      id(0),
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + 1)
			INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.example/users/bob/statuses/1', '200000000000000001',
				?2, CASE i % 4 WHEN 0 THEN 'accepted' WHEN 1 THEN 'pending' WHEN 2 THEN 'rejected' ELSE 'revoked' END,
				'2026-10-01T00:00:00.000Z'
			FROM n`,
      quotes,
      id(0),
    );
  }

  it("indexes the accepted quotes of a status in quoting status order, which the list reads without a sort", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 40, 30);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const plan = sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT status_id FROM quotes INDEXED BY quotes_accepted
					WHERE quoted_status_id = ?1 AND state = 'accepted' AND status_id < ?2 AND status_id > ?3
					ORDER BY status_id DESC LIMIT 20`,
          "200000000000000001",
          ":",
          "",
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("quotes_accepted");
      expect(plan.join("\n")).not.toContain("TEMP B-TREE");
      const listed = sql
        .exec<{ status_id: string }>(
          "SELECT status_id FROM quotes INDEXED BY quotes_accepted WHERE quoted_status_id = ? AND state = 'accepted' ORDER BY status_id DESC",
          "200000000000000001",
        )
        .toArray();
      expect(listed).toHaveLength(7);
    });
  });

  // The index reads the quotes and no status: the same with 200 or 20,000 statuses, and a row or two (the quote and its
  // index entry) more for each quote more.
  it("reads the quotes and no status, however many statuses there are", async () => {
    const measure = async (statuses: number, quotes: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, statuses, quotes);
        const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
        cursor.toArray();
        // Not vacuous: the index holds the accepted quotes.
        expect(
          sql
            .exec(
              "SELECT count(*) AS n FROM quotes INDEXED BY quotes_accepted WHERE state = 'accepted' AND quoted_status_id > ''",
            )
            .one(),
        ).toEqual({ n: Math.floor((quotes + 1) / 4) });
        return cursor.rowsRead;
      });
    };
    const few = await measure(200, 100);
    const statuses = await measure(20_000, 100);
    const quotes = await measure(20_000, 10_000);
    expect(statuses).toBeLessThanOrEqual(few + 10);
    expect(quotes - statuses).toBeLessThanOrEqual(2 * (10_000 - 100));
  }, 120_000);
});

describe("0034_admin_suspension", () => {
  const at = NAMES.indexOf("0034_admin_suspension");
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // `locals` local accounts, each with `tokens` access tokens and a follow of the next account.
  function seed(sql: SqlStorage, locals: number, tokens = 0) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://kopje.test/ap/users/u' || i, 'u' || i FROM n`,
      locals,
    );
    sql.exec(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT id, username || '@example.com', X'00', X'00', 'k' FROM accounts`,
    );
    sql.exec(
      "INSERT INTO oauth_clients (id, secret, name, redirect_uris) VALUES ('c', 'x', 'c', 'urn:ietf:wg:oauth:2.0:oob')",
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes)
			SELECT a.id || '-' || n.i, 'access', 'c', a.id, 'read' FROM accounts a, n`,
      tokens,
    );
    sql.exec(
      `INSERT INTO follows (account_id, target_account_id, state)
			SELECT id, CAST(id + 1 AS TEXT), 'accepted' FROM accounts WHERE CAST(id + 1 AS TEXT) IN (SELECT id FROM accounts)`,
    );
  }

  it("adds the credential epochs and the jobs, whose staged audience a job deletes itself", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 2, 1);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0034_admin_suspension"],
      });
      expect(sql.exec("SELECT DISTINCT epoch FROM oauth_tokens").toArray()).toEqual([{ epoch: 0 }]);
      expect(sql.exec("SELECT credential_epoch FROM local_accounts").toArray()).toEqual([
        { credential_epoch: 0 },
        { credential_epoch: 0 },
      ]);
      sql.exec(
        "INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('suspension', ?, 1, 'reports')",
        id(1),
      );
      expect(() =>
        sql.exec(
          "INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('suspension', ?, 1, 'x')",
          id(1),
        ),
      ).toThrow(/UNIQUE constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('silence', ?, 1, 'x')",
          id(1),
        ),
      ).toThrow(/CHECK constraint failed/);
      const job = sql.exec<{ id: number }>("SELECT id FROM moderation_jobs").one().id;
      sql.exec("INSERT INTO moderation_reach (job_id, inbox) VALUES (?, 'https://a.example/inbox')", job);
      sql.exec("INSERT OR IGNORE INTO moderation_reach (job_id, inbox) VALUES (?, 'https://a.example/inbox')", job);
      expect(sql.exec("SELECT count(*) AS n FROM moderation_reach").one().n).toBe(1);
      // The staged rows do not cascade from their job: it deletes them before itself.
      expect(() => sql.exec("DELETE FROM moderation_jobs WHERE id = ?", job)).toThrow(/FOREIGN KEY constraint failed/);
      sql.exec("DELETE FROM moderation_reach WHERE job_id = ?", job);
      sql.exec("DELETE FROM moderation_jobs WHERE id = ?", job);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("reads no account, token or follow, however many there are", async () => {
    const statements = (MIGRATIONS[at]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    const measure = async (locals: number, tokens: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, locals, tokens);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    const few = await measure(2, 0);
    const many = await measure(500, 20);
    expect(many).toBe(few);
  }, 120_000);
});

describe("0035_streaming_public", () => {
  const at = NAMES.indexOf("0035_streaming_public");
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // A local account with `statuses` public statuses, each with a hashtag.
  function seed(sql: SqlStorage, statuses: number) {
    sql.exec(
      "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
      id(1),
    );
    sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'alice@example.com', X'00', X'00', 'k')",
      id(1),
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, ?2, 'public', '', '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      statuses,
      id(1),
    );
    sql.exec("INSERT INTO status_tags (status_id, name, public) SELECT id, 'cats', 1 FROM statuses");
  }

  it("journals public statuses that are not boosts, and their edits, for feed listeners", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 0);
      sql.exec(
        "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'public:local:media', 1)",
        id(1),
      );
      const status = (n: number, visibility: string, reblogOf: string | null = null) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at)
					VALUES (?, ?, ?, ?, ?, ?, '2026-10-12T00:00:00.000Z')`,
          id(300 + n),
          `https://kopje.test/ap/o/s${n}`,
          id(1),
          reblogOf,
          visibility,
          reblogOf === null ? "<p>x</p>" : "",
        );
      const edit = (n: number) =>
        sql.exec("UPDATE statuses SET edited_at = '2026-10-12T01:00:00.000Z' WHERE id = ?", id(300 + n));
      const journal = () => sql.exec("SELECT kind, subject FROM stream_events ORDER BY id").toArray();
      // Before: a feed alone arms nothing.
      status(1, "public");
      expect(journal()).toEqual([]);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
        ok: true,
        applied: ["0035_streaming_public"],
      });
      status(2, "public");
      status(3, "unlisted");
      status(4, "public", id(302));
      edit(2);
      edit(3);
      expect(journal()).toEqual([
        { kind: "status", subject: id(302) },
        { kind: "edit", subject: id(302) },
      ]);
      // A hashtag key arms them too; `user` arms them for every status, as before.
      sql.exec("DELETE FROM stream_events");
      sql.exec("UPDATE stream_subscriptions SET stream_key = 'hashtag:local:cats'");
      status(5, "public");
      status(6, "private");
      expect(journal()).toEqual([{ kind: "status", subject: id(305) }]);
      sql.exec("INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", id(1));
      status(7, "private");
      expect(journal()).toEqual([
        { kind: "status", subject: id(305) },
        { kind: "status", subject: id(307) },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM stream_delete_tombstones").one().n).toBe(0);
    });
  });

  it("reads the same rows with 0 or 10,000 statuses", async () => {
    // The file's statements: a trigger's body holds statements of its own, and ends at END.
    const statements: string[] = [];
    let statement = "";
    for (const line of (MIGRATIONS[at]?.sql ?? "").split("\n").filter((line) => !line.startsWith("--"))) {
      statement += `${line}\n`;
      const trigger = /^\s*CREATE TRIGGER/i.test(statement);
      if (trigger ? /^END;\s*$/.test(line) : /;\s*$/.test(line)) {
        statements.push(statement);
        statement = "";
      }
    }
    expect(statements).toHaveLength(5);
    const measure = async (statuses: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, statuses);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        expect(sql.exec("SELECT count(*) AS n FROM statuses").one().n).toBe(statuses);
        return read;
      });
    };
    // A table and triggers made: no status, hashtag or other row of the Store is read.
    expect(await measure(10_000)).toBe(await measure(0));
  }, 120_000);
});

describe("0037_quote_policy", () => {
  const NAME = "0037_quote_policy";
  const at = NAMES.indexOf(NAME);
  const id = (n: number) => String(100000000000000000n + BigInt(n));

  // `locals` local accounts, and `statuses` public statuses of the first of them.
  function seed(sql: SqlStorage, locals: number, statuses: number) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://kopje.test/ap/users/u' || i, 'u' || i FROM n`,
      locals,
    );
    sql.exec(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT id, username || '@example.com', X'00', X'00', 'k' FROM accounts`,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, ?2, 'public',
				hex(randomblob(200)), '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      statuses,
      id(1),
    );
  }

  it("leaves every stored status unquotable and gives local accounts the public default", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 2, 3);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT DISTINCT quote_policy FROM statuses").toArray()).toEqual([{ quote_policy: 0 }]);
      expect(sql.exec("SELECT DISTINCT default_quote_policy FROM local_accounts").toArray()).toEqual([
        { default_quote_policy: "public" },
      ]);
      for (const policy of ["followers", "nobody"]) {
        sql.exec("UPDATE local_accounts SET default_quote_policy = ? WHERE account_id = ?", policy, id(1));
      }
      expect(() =>
        sql.exec("UPDATE local_accounts SET default_quote_policy = 'following' WHERE account_id = ?", id(1)),
      ).toThrow(/CHECK constraint failed/);
      expect(() => sql.exec("UPDATE statuses SET quote_policy = NULL")).toThrow(/NOT NULL constraint failed/);
      sql.exec("UPDATE statuses SET quote_policy = ? WHERE id = ?", (2 << 16) | 4, "200000000000000001");
      expect(sql.exec("SELECT quote_policy FROM statuses WHERE id = ?", "200000000000000001").one()).toEqual({
        quote_policy: 131076,
      });
    });
  });

  // Both columns have a constant default, so neither table is rewritten, and the statuses column has no CHECK: the rows
  // read are the same with 10,000 statuses or 500 local accounts as with none. SQLite also tests the local_accounts
  // column's CHECK against each stored local account (a handful on any instance), which the cursor does not count.
  it("reads the same rows however many statuses or local accounts there are", async () => {
    const statements = (MIGRATIONS[at]?.sql ?? "")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .filter((statement) => statement.trim() !== "");
    expect(statements).toHaveLength(2);
    const measure = async (locals: number, statuses: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, locals, statuses);
        let read = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        // Not vacuous: the rows are there, and the columns were added.
        expect(sql.exec("SELECT count(*) AS n, sum(quote_policy) AS p FROM statuses").one()).toEqual({
          n: statuses,
          p: statuses === 0 ? null : 0,
        });
        expect(
          sql.exec("SELECT count(*) AS n FROM local_accounts WHERE default_quote_policy = 'public'").one(),
        ).toEqual({ n: locals });
        return read;
      });
    };
    const few = await measure(2, 0);
    const statuses = await measure(2, 10_000);
    const locals = await measure(500, 0);
    expect(statuses).toBe(few);
    expect(locals).toBe(few);
  }, 120_000);
});

describe("0038_quote_requests", () => {
  const NAME = "0038_quote_requests";
  const at = NAMES.indexOf(NAME);

  // A local account with `statuses` public statuses, and `quotes` quotes among them (status i + 1 quoting status i).
  function seed(sql: SqlStorage, statuses: number, quotes: number) {
    sql.exec(
      `INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/u1', 'u1')`,
    );
    sql.exec(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			VALUES ('100000000000000001', 'u1@example.com', X'00', X'00', 'k')`,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, '100000000000000001', 'public',
				'x', '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      statuses,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
			SELECT CAST(200000000000000000 + i + 1 AS TEXT), 'https://kopje.test/ap/o/' || i,
				CAST(200000000000000000 + i AS TEXT), '100000000000000001',
				CASE i % 2 WHEN 0 THEN 'accepted' ELSE 'pending' END, '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      quotes,
    );
  }

  it("keeps an authorization only while accepted, and records each one retired, by any path", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 4, 3);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const quote = (n: number) => String(200000000000000000n + BigInt(n));
      // 2 quotes 1 (pending), 3 quotes 2 (accepted), 4 quotes 3 (pending).
      expect(() => sql.exec("UPDATE quotes SET authorization_id = 'a' WHERE status_id = ?", quote(2))).toThrow(
        /CHECK constraint failed/,
      );
      sql.exec("UPDATE quotes SET authorization_id = 'a' WHERE status_id = ?", quote(3));
      expect(() => sql.exec("UPDATE quotes SET state = 'revoked' WHERE status_id = ?", quote(3))).toThrow(
        /CHECK constraint failed/,
      );
      sql.exec("UPDATE quotes SET state = 'accepted', authorization_id = 'b' WHERE status_id = ?", quote(4));
      expect(() =>
        sql.exec("UPDATE quotes SET state = 'accepted', authorization_id = 'b' WHERE status_id = ?", quote(2)),
      ).toThrow(/UNIQUE constraint failed/);
      sql.exec("UPDATE quotes SET state = 'revoked', authorization_id = NULL WHERE status_id = ?", quote(3));
      sql.exec("DELETE FROM quotes WHERE status_id = ?", quote(4));
      expect(
        sql.exec("SELECT authorization, actor_uri, pending FROM quote_revocations ORDER BY authorization").toArray(),
      ).toEqual([
        { authorization: "a", actor_uri: "https://kopje.test/ap/users/u1", pending: 0 },
        { authorization: "b", actor_uri: "https://kopje.test/ap/users/u1", pending: 0 },
      ]);
      sql.exec(
        `INSERT INTO quote_requests (activity_uri, actor_uri, instrument_uri, quoted_status_id, answered_at)
				VALUES ('r', 'x', 'i', 's', 1)`,
      );
      expect(() =>
        sql.exec(
          `INSERT INTO quote_requests (activity_uri, actor_uri, instrument_uri, quoted_status_id, answered_at)
					VALUES ('r', 'y', 'i', 's', 2)`,
        ),
      ).toThrow(/UNIQUE constraint failed/);
    });
  });

  // The ALTERs change the schema alone; the CHECK is tested against each stored quote (all NULL), so the rows read
  // grow with the quotes and with nothing else.
  it("reads the stored quotes once, for the CHECK, and nothing else", async () => {
    const measure = async (statuses: number, quotes: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, statuses, quotes);
        // The file in one call, as the kernel runs it.
        const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
        cursor.toArray();
        const read = cursor.rowsRead;
        expect(sql.exec("SELECT count(*) AS n FROM quotes WHERE authorization_id IS NULL").one()).toEqual({
          n: quotes,
        });
        return read;
      });
    };
    const none = await measure(1, 0);
    expect(await measure(10_001, 0)).toBe(none);
    const some = (await measure(1_001, 1_000)) - none;
    const twice = (await measure(2_001, 2_000)) - none;
    expect(some).toBeLessThanOrEqual(2 * 1_000 + 2);
    expect(Math.abs(twice - 2 * some)).toBeLessThanOrEqual(2);
  }, 120_000);
});

describe("0039_quotes_local", () => {
  const NAME = "0039_quotes_local";
  const at = NAMES.indexOf(NAME);
  const status = (n: number) => String(200000000000000000n + BigInt(n));

  // A remote account with `statuses` public statuses, and `quotes` quotes among them (status i + 1 quoting status i,
  // each naming the stamp s<i>).
  function seed(sql: SqlStorage, statuses: number, quotes: number) {
    sql.exec(
      `INSERT INTO accounts (id, uri, username, domain)
			VALUES ('100000000000000001', 'https://remote.test/users/u1', 'u1', 'remote.test')`,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
			SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.test/o/' || i, '100000000000000001', 'public',
				'x', '2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      statuses,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, updated_at)
			SELECT CAST(200000000000000000 + i + 1 AS TEXT), 'https://remote.test/o/' || i,
				CAST(200000000000000000 + i AS TEXT), '100000000000000001', 'pending', 'https://remote.test/s' || i,
				'2026-10-12T00:00:00.000Z'
			FROM n WHERE ?1 > 0`,
      quotes,
    );
  }

  it("marks every stored quote received, and keeps one local quote per stamp and quoted author", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql, 5, 4);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT DISTINCT local FROM quotes").toArray()).toEqual([{ local: 0 }]);
      expect(() => sql.exec("UPDATE quotes SET local = 2 WHERE status_id = ?", status(2))).toThrow(
        /CHECK constraint failed/,
      );
      // Received quotes may name one stamp many times; local ones once per quoted author.
      sql.exec(
        "UPDATE quotes SET approval_uri = 'https://remote.test/s' WHERE status_id IN (?, ?)",
        status(2),
        status(3),
      );
      sql.exec("UPDATE quotes SET local = 1, approval_uri = 'https://remote.test/t' WHERE status_id = ?", status(4));
      expect(() =>
        sql.exec("UPDATE quotes SET local = 1, approval_uri = 'https://remote.test/t' WHERE status_id = ?", status(5)),
      ).toThrow(/UNIQUE constraint failed/);
      sql.exec("UPDATE quotes SET local = 1, approval_uri = NULL WHERE status_id = ?", status(5));
      sql.exec("UPDATE quotes SET local = 1, approval_uri = NULL WHERE status_id = ?", status(3));
    });
  });

  // The ALTER's CHECK is tested against each stored quote, and the index reads each once: the rows read grow with the
  // quotes (linearly, give or take the index build's own page reads) and with nothing else.
  it("reads the stored quotes, and nothing else", async () => {
    const measure = async (statuses: number, quotes: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, statuses, quotes);
        const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
        cursor.toArray();
        const read = cursor.rowsRead;
        expect(sql.exec("SELECT count(*) AS n FROM quotes WHERE local = 0").one()).toEqual({ n: quotes });
        return read;
      });
    };
    const none = await measure(1, 0);
    expect(await measure(10_001, 0)).toBe(none);
    const some = (await measure(1_001, 1_000)) - none;
    const twice = (await measure(2_001, 2_000)) - none;
    expect(some).toBeLessThanOrEqual(2 * 1_000 + 2);
    expect(Math.abs(twice - 2 * some)).toBeLessThanOrEqual(2);
  }, 120_000);
});

// The reporter and the reported account of the report notification migrations (0040, 0041).
const REPORTER = "100000000000000001";
const TARGET = "100000000000000002";

// A local reporter with `notifications` mentions of it by the target, and one report of the target.
function seedReport(sql: SqlStorage, notifications: number) {
  sql.exec(
    `INSERT INTO accounts (id, uri, username, domain) VALUES
			(?1, 'https://kopje.test/ap/users/r', 'r', NULL), (?2, 'https://remote.test/users/t', 't', 'remote.test')`,
    REPORTER,
    TARGET,
  );
  sql.exec(
    "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'r@example.com', X'00', X'00', 'k')",
    REPORTER,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
		SELECT CAST(200000000000000000 + i AS TEXT), 'https://remote.test/o/' || i, ?2, 'public', 'x',
			'2026-10-12T00:00:00.000Z'
		FROM n WHERE ?1 > 0`,
    notifications,
    TARGET,
  );
  sql.exec(
    `INSERT INTO notifications (account_id, type, from_account_id, status_id)
		SELECT ?1, 'mention', ?2, id FROM statuses`,
    REPORTER,
    TARGET,
  );
  sql.exec(
    `INSERT INTO reports (id, account_id, target_account_id, uri, created_at)
		VALUES (7, ?, ?, 'https://kopje.test/actor#reports/7', '2026-10-12T00:00:00.000Z')`,
    REPORTER,
    TARGET,
  );
}

describe("0040_report_notifications", () => {
  const NAME = "0040_report_notifications";
  const at = NAMES.indexOf(NAME);

  it("names a notification's report, which takes it along when deleted, and keeps the natural key", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seedReport(sql, 2);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT DISTINCT report_id FROM notifications").toArray()).toEqual([{ report_id: null }]);
      const admin =
        "INSERT INTO notifications (account_id, type, from_account_id, report_id) VALUES (?, 'admin.report', ?, ?)";
      expect(() => sql.exec(admin, REPORTER, TARGET, 8)).toThrow(/FOREIGN KEY constraint failed/);
      sql.exec(admin, REPORTER, TARGET, 7);
      // One admin.report per recipient and sender (notifications_natural is unchanged).
      sql.exec(
        `INSERT INTO reports (id, account_id, target_account_id, uri, created_at)
				VALUES (8, ?, ?, 'https://kopje.test/actor#reports/8', '2026-10-12T00:00:00.000Z')`,
        REPORTER,
        TARGET,
      );
      expect(() => sql.exec(admin, REPORTER, TARGET, 8)).toThrow(/UNIQUE constraint failed/);
      const plan = sql
        .exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE report_id = 7")
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("notifications_report");
      sql.exec("DELETE FROM reports WHERE id = 7");
      expect(sql.exec("SELECT count(*) AS n FROM notifications WHERE type = 'admin.report'").one()).toEqual({ n: 0 });
      expect(sql.exec("SELECT count(*) AS n FROM notifications").one()).toEqual({ n: 2 });
    });
  });

  // The ALTER reads nothing; the partial index reads each notification once: the rows read grow with the
  // notifications (linearly, give or take the index build's own page reads) and with nothing else.
  it("reads the stored notifications, and nothing else", async () => {
    const measure = async (notifications: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seedReport(sql, notifications);
        const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
        cursor.toArray();
        return cursor.rowsRead;
      });
    };
    const none = await measure(0);
    const some = (await measure(1_000)) - none;
    const twice = (await measure(2_000)) - none;
    expect(some).toBeLessThanOrEqual(1_000 + 2);
    expect(Math.abs(twice - 2 * some)).toBeLessThanOrEqual(2);
  }, 120_000);
});

describe("0041_report_notifications_key", () => {
  const NAME = "0041_report_notifications_key";
  const at = NAMES.indexOf(NAME);

  it("keys an admin.report by its report, and every other notification as before", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seedReport(sql, 0);
      sql.exec(
        `INSERT INTO reports (id, account_id, target_account_id, uri, created_at)
				VALUES (8, ?, ?, 'https://kopje.test/actor#reports/8', '2026-10-12T00:00:00.000Z')`,
        REPORTER,
        TARGET,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const admin =
        "INSERT INTO notifications (account_id, type, from_account_id, report_id) VALUES ('100000000000000001', 'admin.report', '100000000000000002', ?)";
      sql.exec(admin, 7);
      sql.exec(admin, 8);
      expect(() => sql.exec(admin, 8)).toThrow(/UNIQUE constraint failed/);
      const follow =
        "INSERT INTO notifications (account_id, type, from_account_id) VALUES ('100000000000000001', 'follow', '100000000000000002')";
      sql.exec(follow);
      expect(() => sql.exec(follow)).toThrow(/UNIQUE constraint failed/);
      const plan = sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE account_id = '1' AND type = 'mention'
					AND from_account_id = '2' AND IFNULL(status_id, '') = '3'`,
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("notifications_natural");
    });
  });
});

describe("0042_report_action_fence", () => {
  const NAME = "0042_report_action_fence";
  const at = NAMES.indexOf(NAME);
  const SUSPENDED_AT = "2026-10-12T00:00:00.000Z";
  // The file's statements, in order (its comments dropped; no statement holds a semicolon).
  const STATEMENTS = (MIGRATIONS[at]?.sql ?? "")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");

  function log(sql: SqlStorage, id: number, action: string, type: "Report" | "Account", target: string, detail = {}) {
    sql.exec(
      `INSERT INTO admin_actions (id, actor, account_id, action, target_type, target_id, detail, created_at)
			VALUES (?, 'oauth', ?, ?, ?, ?, ?, '2026-10-12T00:00:00.000Z')`,
      id,
      REPORTER,
      action,
      type,
      target,
      JSON.stringify(detail),
    );
  }

  function report(sql: SqlStorage, id: number, target = TARGET) {
    sql.exec(
      `INSERT INTO reports (id, account_id, target_account_id, uri, created_at)
			VALUES (?1, ?2, ?3, 'https://kopje.test/actor#reports/' || ?1, '2026-10-12T00:00:00.000Z')`,
      id,
      REPORTER,
      target,
    );
  }

  // REPORTER suspended at SUSPENDED_AT in epoch 1, its suspension job still in the report phase.
  function suspended(sql: SqlStorage) {
    sql.exec(
      "UPDATE local_accounts SET suspended_at = ?, credential_epoch = 1 WHERE account_id = ?",
      SUSPENDED_AT,
      REPORTER,
    );
    sql.exec(
      `INSERT INTO moderation_jobs (kind, account_id, generation, since, report_bound, phase)
			VALUES ('suspension', ?, 1, ?, 1000, 'reports')`,
      REPORTER,
      SUSPENDED_AT,
    );
  }

  it("carries each report's newest log id over, and each running suspension job's own suspend row", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seedReport(sql, 0);
      report(sql, 8);
      report(sql, 9);
      log(sql, 1, "resolve", "Report", "7");
      log(sql, 2, "suspend", "Account", REPORTER, { suspended_at: "2026-10-11T00:00:00.000Z" });
      log(sql, 3, "reopen", "Report", "7");
      log(sql, 4, "update", "Report", "8");
      log(sql, 5, "suspend", "Account", REPORTER, { suspended_at: SUSPENDED_AT });
      sql.exec(
        "INSERT INTO moderation_jobs (kind, account_id, generation, phase) VALUES ('tokens', ?, 1, 'tokens')",
        REPORTER,
      );
      // The first suspension's job, of an epoch that ended: it never resolves again, so it keeps NULL.
      sql.exec(
        `INSERT INTO moderation_jobs (kind, account_id, generation, since, phase)
				VALUES ('suspension', ?, 0, '2026-10-11T00:00:00.000Z', 'reports')`,
        REPORTER,
      );
      suspended(sql);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT id, last_action_id FROM reports ORDER BY id").toArray()).toEqual([
        { id: 7, last_action_id: 3 },
        { id: 8, last_action_id: 4 },
        { id: 9, last_action_id: null },
      ]);
      expect(sql.exec("SELECT kind, action_bound FROM moderation_jobs ORDER BY id").toArray()).toEqual([
        { kind: "tokens", action_bound: null },
        { kind: "suspension", action_bound: null },
        { kind: "suspension", action_bound: 5 },
      ]);
      // The jobs are sought by their unique key, from the suspended accounts, never scanned.
      const plan = sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${STATEMENTS.at(-1)}`)
        .toArray()
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toMatch(
        /SEARCH moderation_jobs USING INDEX sqlite_autoindex_moderation_jobs_1 \(account_id=\? AND kind=\? AND generation=\?\)/,
      );
      expect(plan).not.toMatch(/SCAN moderation_jobs/);
    });
  });

  // Before the upgrade: REPORTER is suspended, then the admin reopens a report on REPORTER; `pruned` drops both log
  // rows before the upgrade, while the job is still pending. The job's first round then runs.
  async function reopenedAcrossUpgrade(pruned: boolean) {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seedReport(sql, 0);
      report(sql, 10, REPORTER);
      report(sql, 11, REPORTER);
      log(sql, 1, "resolve", "Report", "10");
      log(sql, 2, "suspend", "Account", REPORTER, { suspended_at: SUSPENDED_AT });
      log(sql, 3, "reopen", "Report", "10");
      log(sql, 4, "update", "Report", "7");
      suspended(sql);
      if (pruned) {
        sql.exec("DELETE FROM admin_actions WHERE id <= 3");
      }
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // The round of this build, on the schema it runs on: the rest of the migrations applied, as a deploy does.
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      state.storage.transactionSync(() =>
        moderationRound(new Db(sql, (fn) => state.storage.transactionSync(fn)), Date.parse(SUSPENDED_AT)),
      );
      return {
        bound: sql.exec("SELECT action_bound FROM moderation_jobs").one().action_bound,
        reports: sql
          .exec("SELECT id, action_taken_at IS NOT NULL AS resolved FROM reports WHERE id >= 10 ORDER BY id")
          .toArray(),
      };
    });
  }

  it("leaves open a report reopened after a suspension from before the upgrade, also when the log was pruned", async () => {
    expect(await reopenedAcrossUpgrade(false)).toEqual({
      bound: 2,
      reports: [
        { id: 10, resolved: 0 },
        { id: 11, resolved: 1 },
      ],
    });
    // The suspension's row is gone, so its bound is unknown: the job resolves none, and leaves them to the admin.
    expect(await reopenedAcrossUpgrade(true)).toEqual({
      bound: null,
      reports: [
        { id: 10, resolved: 0 },
        { id: 11, resolved: 0 },
      ],
    });
  });

  type Scale = { reports?: number; log?: number; current?: number; obsolete?: number };

  // The rows each statement of the file reads, summed, on a store of `reports` reports, `log` logged report writes,
  // `current` suspended accounts each with its suspend row and its job in the report phase, and `obsolete` jobs of
  // epochs that ended (REPORTER's, which has a suspend row too).
  async function cost({ reports = 0, log = 0, current = 0, obsolete = 0 }: Scale) {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seedReport(sql, 0);
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 8 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + 7)
				INSERT INTO reports (id, account_id, target_account_id, uri, created_at)
				SELECT i, ?2, ?3, 'https://kopje.test/actor#reports/' || i, '2026-10-12T00:00:00.000Z' FROM n WHERE ?1 > 0`,
        reports,
        REPORTER,
        TARGET,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO admin_actions (actor, account_id, action, target_type, target_id, created_at)
				SELECT 'oauth', ?2, 'update', 'Report', '7', '2026-10-12T00:00:00.000Z' FROM n WHERE ?1 > 0`,
        log,
        REPORTER,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT CAST(300000000000000000 + i AS TEXT), 'https://kopje.test/ap/users/s' || i, 's' || i, NULL
				FROM n WHERE ?1 > 0`,
        current,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, suspended_at, credential_epoch)
				SELECT id, username || '@example.com', X'00', X'00', 'k', ?1, 2 FROM accounts WHERE username GLOB 's*'`,
        SUSPENDED_AT,
      );
      sql.exec(
        `INSERT INTO moderation_jobs (kind, account_id, generation, since, phase)
				SELECT 'suspension', account_id, 2, ?1, 'reports' FROM local_accounts WHERE credential_epoch = 2`,
        SUSPENDED_AT,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO moderation_jobs (kind, account_id, generation, since, phase)
				SELECT 'suspension', ?2, i, ?3, 'reports' FROM n WHERE ?1 > 0`,
        obsolete,
        REPORTER,
        SUSPENDED_AT,
      );
      sql.exec(
        `INSERT INTO admin_actions (actor, account_id, action, target_type, target_id, detail, created_at)
				SELECT 'oauth', ?1, 'suspend', 'Account', account_id, json_object('suspended_at', ?2), ?2
				FROM local_accounts`,
        REPORTER,
        SUSPENDED_AT,
      );
      let read = 0;
      for (const statement of STATEMENTS) {
        const cursor = sql.exec(statement);
        cursor.toArray();
        read += cursor.rowsRead;
      }
      expect(sql.exec("SELECT count(*) AS n FROM moderation_jobs WHERE action_bound IS NOT NULL").one()).toEqual({
        n: current,
      });
      return read;
    });
  }

  // The carry-over reads the log twice and seeks each suspended account's current job: the rows read grow with the
  // log and the current jobs, and never with the reports or with jobs of epochs that ended.
  it("reads the log and the current jobs, and nothing that grows with the reports or obsolete jobs", async () => {
    const none = await cost({});
    const logged = (await cost({ log: 1_000 })) - none;
    const twice = (await cost({ log: 2_000 })) - none;
    expect(logged).toBeGreaterThanOrEqual(2 * 1_000);
    expect(logged).toBeLessThanOrEqual(3 * 1_000 + 3);
    expect(Math.abs(twice - 2 * logged)).toBeLessThanOrEqual(3);
    expect(await cost({ reports: 10_000 })).toBe(none);
    const jobs = (await cost({ current: 100 })) - none;
    const jobsTwice = (await cost({ current: 200 })) - none;
    expect(jobs).toBeGreaterThan(0);
    expect(Math.abs(jobsTwice - 2 * jobs)).toBeLessThanOrEqual(3);
    // The log at its cap, and a backlog of 5,000 jobs of ended epochs, besides the current ones.
    const capped = await cost({ log: MODERATION_LOG_KEEP, current: 100 });
    expect(await cost({ log: MODERATION_LOG_KEEP, current: 100, obsolete: 5_000, reports: 10_000 })).toBe(capped);
  }, 300_000);
});

describe("0044_delivery_provenance", () => {
  const NAME = "0044_delivery_provenance";
  const at = NAMES.indexOf(NAME);

  // The rows the file reads on a store of `deliveries` queued rows, and what an old row holds after it.
  async function upgrade(deliveries: number) {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
				VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')`,
      );
      sql.exec(
        `INSERT INTO outbound_activities (id, account_id, body, created_at)
				VALUES (1, '100000000000000001', '{"activity":{"type":"Create"},"audience":{"followers":true,"accounts":[]}}', 0)`,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at)
				SELECT 1, '100000000000000001', 'https://s' || i || '.example/inbox', 'https://s' || i || '.example',
					'pending', 0, 0 FROM n WHERE ?1 > 0`,
        deliveries,
      );
      const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
      cursor.toArray();
      return {
        read: cursor.rowsRead,
        written: cursor.rowsWritten,
        first: sql
          .exec("SELECT recipient_accounts, recipient_domains, recipients_many FROM deliveries ORDER BY id LIMIT 1")
          .toArray(),
      };
    });
  }

  // Each ALTER changes the schema alone: no row is read or written, however many deliveries are queued.
  it("reads and writes no delivery, and leaves queued rows without provenance", async () => {
    const none = await upgrade(0);
    const many = await upgrade(10_000);
    expect(many.read).toBe(none.read);
    expect(many.written).toBe(none.written);
    expect(many.first).toEqual([{ recipient_accounts: null, recipient_domains: null, recipients_many: null }]);
  }, 120_000);
});

describe("0045_remote_suspension", () => {
  const NAME = "0045_remote_suspension";
  const at = NAMES.indexOf(NAME);
  const statements = (MIGRATIONS[at]?.sql ?? "")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .filter((statement) => statement.trim() !== "");

  // `accounts` remote accounts, every second one being deleted, with `follows` follows of each; and one local account.
  function seed(sql: SqlStorage, accounts: number, follows: number) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO accounts (id, uri, username, domain, deleted_at) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://remote.example/users/u' || i, 'u' || i, 'remote.example',
				CASE WHEN i % 2 = 0 THEN '2026-10-01T00:00:00.000Z' END FROM n`,
      accounts,
    );
    sql.exec(
      "INSERT INTO accounts (id, uri, username) VALUES ('900000000000000000', 'https://kopje.test/ap/users/l', 'l')",
    );
    for (let k = 1; k <= follows; k++) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO follows (account_id, target_account_id, state) SELECT CAST(100000000000000000 + i AS TEXT),
					CAST(100000000000000000 + (i + CAST(?2 AS INTEGER)) % CAST(?1 AS INTEGER) AS TEXT), 'accepted' FROM n`,
        accounts,
        k,
      );
    }
  }

  it("indexes the suspended and the active accounts by id, and drops the index it replaces", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seed(sql, 4, 0);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const at0 = "2026-10-18T00:00:00.000Z";
      sql.exec(
        "UPDATE accounts SET suspended_at = ?, suspension_source = 'account' WHERE id = '100000000000000001'",
        at0,
      );
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail);
      const suspended = "SELECT id FROM accounts INDEXED BY accounts_suspended WHERE suspended_at IS NOT NULL";
      expect(sql.exec(suspended).toArray()).toEqual([{ id: "100000000000000001" }]);
      expect(plan(suspended)).toEqual(["SCAN accounts USING INDEX accounts_suspended"]);
      const active =
        "SELECT id FROM accounts INDEXED BY accounts_active WHERE deleted_at IS NULL AND suspended_at IS NULL ORDER BY id";
      expect(sql.exec(active).toArray()).toEqual([{ id: "100000000000000003" }, { id: "900000000000000000" }]);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'accounts_available'").toArray()).toEqual([]);
      const unsuperseded =
        "SELECT id FROM outbound_activities WHERE account_id = 'a' AND object_uri = 'o' AND superseded = 0 ORDER BY id";
      expect(plan(unsuperseded)).toEqual([
        "SEARCH outbound_activities USING COVERING INDEX outbound_activities_unsuperseded (account_id=? AND object_uri=?)",
      ]);
      sql.exec(
        "INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase) VALUES ('account', 'x', 'account', 0, 'reports')",
      );
      expect(() =>
        sql.exec(
          "INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase) VALUES ('account', 'x', 'account', 0, 'reports')",
        ),
      ).toThrow(/UNIQUE constraint failed/);
      expect(() =>
        sql.exec(
          "INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase) VALUES ('silence', 'y', 'account', 0, 'reports')",
        ),
      ).toThrow(/CHECK constraint failed/);
    });
  });

  it("reads each account a bounded number of times, and no follow", async () => {
    const measure = async (accounts: number, follows: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        seed(sql, accounts, follows);
        let read = 0;
        let written = 0;
        for (const statement of statements) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
          written += cursor.rowsWritten;
        }
        return { read, written };
      });
    };
    const few = await measure(1000, 0);
    const crowded = await measure(1000, 30);
    const many = await measure(10_000, 0);
    // The two index builds read the accounts a bounded number of times; the follows are not read.
    expect(crowded.read).toBeLessThanOrEqual(few.read + 10);
    expect(many.read - few.read).toBeLessThanOrEqual(4 * (10_000 - 1000));
    expect(many.read).toBeGreaterThan(few.read);
    // The index of the active accounts holds every available one; nothing else is written per account.
    expect(many.written - few.written).toBeLessThanOrEqual(2 * (10_000 - 1000));
  }, 120_000);
});

describe("0046_instance_domain_blocks", () => {
  const NAME = "0046_instance_domain_blocks";
  const at = NAMES.indexOf(NAME);

  it("stores one block per domain with an id never given twice, refuses a deeper or unnormalized domain, and seeks suspend blocks", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      // Nothing of the existing schema is read: a store with accounts upgrades the same way.
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://r.example/u', 'u', 'r.example')",
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const insert = (domain: string, severity = "suspend") =>
        sql
          .exec<{ id: number }>(
            "INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at) VALUES (?, ?, 'x', 'x') RETURNING id",
            domain,
            severity,
          )
          .one().id;
      expect(insert("a.example")).toBe(1);
      expect(() => insert("a.example", "noop")).toThrow(/UNIQUE constraint failed/);
      for (const refused of ["A.example", "example", "a.b.c.d.e.f.g.h.example", ""]) {
        expect(() => insert(refused)).toThrow(/CHECK constraint failed/);
      }
      expect(() => insert("b.example", "silence")).toThrow(/CHECK constraint failed/);
      expect(insert("a.b.c.d.e.f.g.example", "noop")).toBe(2);
      sql.exec("DELETE FROM instance_domain_blocks WHERE id = 2");
      expect(insert("c.example")).toBe(3);
      const plan = sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT 1 FROM instance_domain_blocks INDEXED BY instance_domain_blocks_suspend
					WHERE severity = 'suspend'`,
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan).toEqual(["SCAN instance_domain_blocks USING COVERING INDEX instance_domain_blocks_suspend"]);
    });
  });
});

describe("0047_status_mentions_shown", () => {
  const NAME = "0047_status_mentions_shown";
  const at = NAMES.indexOf(NAME);

  it("indexes the mentions that are not silent, built over the existing rows, as the presenter reads them", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://r.example/a', 'a', 'r.example'),
					('100000000000000002', 'https://r.example/b', 'b', 'r.example')`,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				VALUES ('200000000000000001', 'https://r.example/s', '100000000000000001', 'public', 'x')`,
      );
      sql.exec(
        `INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id) VALUES
					('200000000000000001', '100000000000000001', 1, 0, '100000000000000001'),
					('200000000000000001', '100000000000000002', 0, 0, '100000000000000001')`,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const shown = sql
        .exec<{ account_id: string }>(
          `SELECT account_id FROM status_mentions INDEXED BY status_mentions_shown
					WHERE status_id = '200000000000000001' AND silent = 0 ORDER BY account_id LIMIT 200`,
        )
        .toArray();
      expect(shown).toEqual([{ account_id: "100000000000000002" }]);
      const plan = sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT account_id FROM status_mentions INDEXED BY status_mentions_shown
					WHERE status_id = ?1 AND silent = 0 ORDER BY account_id LIMIT 200`,
          "200000000000000001",
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan).toEqual(["SEARCH status_mentions USING COVERING INDEX status_mentions_shown (status_id=?)"]);
    });
  });
});

describe("0048_stored_bounds", () => {
  const NAME = "0048_stored_bounds";
  const at = NAMES.indexOf(NAME);
  const REFUSED = (table: string) => new RegExp(`${table}: a value past its stored bound`);

  it("stores each covered value as P(x), keeps values at their bounds, and leaves only fixed points", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seedBounded(sql);
      const tables = TABLES;
      const expected = tables.map((table) => sql.exec(storedSql(table, COLUMNS_0048)).toArray());
      for (const table of tables) {
        expect(sql.exec<{ n: number }>(movedCountSql(table, COLUMNS_0048)).one().n, table).toBeGreaterThanOrEqual(2);
      }

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // Each stored value is, byte for byte (hex), P of the value before, row by row, by 0048's projections.
      expect(tables.map((table) => sql.exec(columnsSql(table)).toArray())).toEqual(expected);
      expect(tables.map((table) => sql.exec<{ n: number }>(movedCountSql(table, COLUMNS_0048)).one().n)).toEqual([
        0, 0, 0, 0,
      ]);
      // The rows at their bounds are unchanged; the JSON-bounded values of 400,000 U+0001 are past their bounds.
      for (const table of tables) {
        const rows = sql.exec(textSql(table)).toArray();
        expect(rows[0]).toMatchObject(valuesOf(table, "at"));
        const flood = rows[2] ?? {};
        for (const { column } of JSON_BOUNDED.filter((j) => j.table === table)) {
          expect(flood[column]).toBe(column === "spoiler_text" ? "\u0001".repeat(2730) : "");
        }
      }
      // Lone surrogate bytes are cut by SQLite's characters: the display name at its bound is kept, the one past it
      // keeps 2,048 of its three-byte characters.
      const names = sql
        .exec<{ bytes: number }>(
          "SELECT length(CAST(display_name AS BLOB)) AS bytes FROM accounts WHERE hex(display_name) GLOB 'EDA080*'",
        )
        .toArray();
      expect(names).toEqual([{ bytes: 3 * 2048 }, { bytes: 3 * 2048 }]);
      // A media URL past its bound is stored as '', the column being NOT NULL.
      expect(sql.exec("SELECT count(*) AS n FROM media_attachments WHERE url = ''").one().n).toBe(2);
    });
  }, 120_000);

  it("refuses a value one past its bound on insert and update, and accepts one at it", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const insert = inserter(sql);
      insert("accounts", {});
      insert("statuses", {});
      for (const { table, column, at: value, past } of BOUNDED) {
        const own = insert(table, { [column]: value });
        const key = table === "status_edits" ? "rowid" : "id";
        for (const over of past) {
          expect(() => insert(table, { [column]: over }), `${table}.${column}`).toThrow(REFUSED(table));
          expect(() => sql.exec(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`, over, own)).toThrow(
            REFUSED(table),
          );
        }
        sql.exec(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`, value, own);
        expect(sql.exec(`SELECT ${column} AS v FROM ${table} WHERE ${key} = ?`, own).one().v).toBe(value);
      }
    });
  }, 120_000);

  it("fails by its check on an uploaded media URL past the bound, and leaves the Store unmigrated", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seedBounded(sql);
      sql.exec(
        "UPDATE media_attachments SET file_token = 'token', url = ? WHERE id = '300000000000000001'",
        "https://kopje.test/".padEnd(2049, "x"),
      );
      const before = TABLES.map((table) => sql.exec(columnsSql(table)).toArray());
      const result = await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(!result.ok && result.detail).toContain("CHECK constraint failed: tokened_media_url_within_2048_bytes");
      expect(bookkeeping(sql).map((m) => m.name)).toEqual(NAMES.slice(0, at));
      expect(TABLES.map((table) => sql.exec(columnsSql(table)).toArray())).toEqual(before);
      expect(
        sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*_bounds_*'").toArray(),
      ).toEqual([]);
    });
  }, 120_000);
});

describe("0049_instance_bounds", () => {
  const NAME = "0049_instance_bounds";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /instance_settings: a value past its stored bound/;
  const astral = "\u{1F600}";
  const ENCODER = new TextEncoder();
  const bytes = (text: string) => ENCODER.encode(text).length;
  // 50,000 UTF-8 bytes exactly, of three-byte characters and two ASCII ones.
  const documentAt = `${"日".repeat(16_666)}aa`;
  const emailAt = `${"a".repeat(254 - "@example.com".length)}@example.com`;
  const rulesAt = JSON.stringify(["r".repeat(65_536 - 4)]);
  // Each covered name at its bound (kept), and one past it in its unit (refused, and rewritten by the migration).
  const BOUNDS: Record<InstanceSettingName, { at: string; past: string[] }> = {
    title: { at: astral.repeat(1024), past: [astral.repeat(1025), `${"t".repeat(1024)}\u3000`] },
    description: { at: astral.repeat(200), past: [astral.repeat(201)] },
    contact_email: { at: emailAt, past: [`a${emailAt}`] },
    rules: { at: rulesAt, past: [JSON.stringify(["r".repeat(65_536 - 3)]), '{"a":1}', "[1,", ""] },
    extended_description: { at: documentAt, past: [`${documentAt}a`, " \t\n\v\f\r"] },
    privacy_policy: { at: documentAt, past: [`${documentAt}a`, ""] },
    terms_of_service: { at: documentAt, past: [`${documentAt}a`, "\v"] },
    terms_of_service_effective_date: {
      at: "2026-11-01",
      past: ["2026-02-30", "2026-1-05", " 2026-11-01", "2026-11-1 "],
    },
    show_domain_blocks: { at: "users", past: ["everyone", "Users", "all "] },
    show_domain_blocks_rationale: { at: "all", past: ["", "disabled\u0000"] },
    extended_description_updated_at: {
      at: "2026-10-19T00:00:00.000Z",
      past: ["2026-10-19T00:00:00Z", "2026-10-19T24:00:00.000Z", "2026-02-30T00:00:00.000Z"],
    },
    privacy_policy_updated_at: { at: "9999-12-31T23:59:59.999Z", past: ["2026-10-19 00:00:00.000Z"] },
  };
  // Names 0049 does not cover, with values far past any covered bound.
  const UNCOVERED = { domain: "d".repeat(70_000), admin_email: " ", web_client_id: "" };
  const rows = (sql: SqlStorage) =>
    sql.exec<{ name: string; value: string }>("SELECT name, value FROM instance_settings ORDER BY name").toArray();
  const insert = (sql: SqlStorage, values: Record<string, string>) => {
    for (const [name, value] of Object.entries(values)) {
      sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", name, value);
    }
  };

  it("measures each bound in its unit", () => {
    expect([bytes(documentAt), documentAt.length, bytes(emailAt), bytes(rulesAt)]).toEqual([
      50_000, 16_668, 254, 65_536,
    ]);
    expect([...BOUNDS.title.at].length).toBe(1024);
    expect(bytes(BOUNDS.rules.past[0] ?? "")).toBe(65_537);
  });

  // One round per value of each name (a name holds one row): every value at its bound, then each value past it in
  // turn, with the uncovered names beside them.
  const rounds: Record<string, string>[] = [
    Object.fromEntries(INSTANCE_SETTING_NAMES.map((name) => [name, BOUNDS[name].at])),
    ...[0, 1, 2, 3].map((i) =>
      Object.fromEntries(
        INSTANCE_SETTING_NAMES.flatMap((name) => {
          const past = BOUNDS[name].past[i];
          return past === undefined ? [] : [[name, past]];
        }),
      ),
    ),
  ];
  for (const [round, values] of rounds.entries()) {
    it(`stores each covered value as P(x) and leaves the other names alone (round ${round})`, async () => {
      const store = freshStore();
      await runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        insert(sql, { ...values, ...UNCOVERED });
        const expected = rows(sql).flatMap(({ name, value }) => {
          const bound = INSTANCE_SETTING_BOUNDS[name as InstanceSettingName];
          if (bound === undefined) {
            return [{ name, value }];
          }
          const stored = sql.exec<{ v: string | null }>(`SELECT ${bound.projection("?1")} AS v`, value).one().v;
          // The writer agrees with P on these normalized values.
          expect(storedInstanceSetting(name as InstanceSettingName, value), name).toBe(stored);
          return stored === null ? [] : [{ name, value: stored }];
        });
        expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
          ok: true,
          applied: [NAME],
        });
        expect(rows(sql)).toEqual(expected);
        if (round === 0) {
          expect(rows(sql)).toHaveLength(INSTANCE_SETTING_NAMES.length + 3);
        } else {
          // Only the cut names keep a row past their bound, cut.
          expect(rows(sql).map((row) => row.name)).toEqual(
            [
              "admin_email",
              "domain",
              "web_client_id",
              ...(round === 1 ? ["description", "title"] : round === 2 ? ["title"] : []),
            ].toSorted(),
          );
        }
      });
    }, 120_000);
  }

  it("refuses a value one past its bound on insert and update, and accepts one at it", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      for (const name of INSTANCE_SETTING_NAMES) {
        const { at: value, past } = BOUNDS[name];
        for (const over of past) {
          expect(() => sql.exec("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, over), name).toThrow(
            REFUSED,
          );
        }
        sql.exec("INSERT INTO instance_settings (name, value) VALUES (?, ?)", name, value);
        for (const over of past) {
          expect(() => sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", over, name), name).toThrow(
            REFUSED,
          );
        }
        expect(sql.exec("SELECT value AS v FROM instance_settings WHERE name = ?", name).one().v).toBe(value);
      }
      // A rename into a covered name is checked too; uncovered names take anything.
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('scratch', ?)", "x".repeat(300));
      expect(() =>
        sql.exec("UPDATE instance_settings SET name = 'contact_email_x' WHERE name = 'scratch'"),
      ).not.toThrow();
      sql.exec("DELETE FROM instance_settings WHERE name = 'contact_email'");
      expect(() =>
        sql.exec("UPDATE instance_settings SET name = 'contact_email' WHERE name = 'contact_email_x'"),
      ).toThrow(REFUSED);
      insert(sql, UNCOVERED);
      // A Unicode space is text, not blank.
      expect(() => sql.exec("UPDATE instance_settings SET value = '\u3000' WHERE name = 'title'")).not.toThrow();
    });
  }, 120_000);

  it("indexes the suspend blocks by domain, which the public list's chunk query searches", async () => {
    const store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      const plan = state.storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT domain, obfuscate, public_comment FROM instance_domain_blocks
					INDEXED BY instance_domain_blocks_public WHERE severity = 'suspend' AND domain > ?1 ORDER BY domain LIMIT 500`,
          "",
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan).toEqual(["SEARCH instance_domain_blocks USING INDEX instance_domain_blocks_public (domain>?)"]);
    });
  });
});

describe("0050_follow_recommendation_mutes", () => {
  const NAME = "0050_follow_recommendation_mutes";
  const at = NAMES.indexOf(NAME);

  it("stores one dismissal per local account and known account, gone with either, found by target", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      // Nothing of the existing schema is read: a store with accounts upgrades the same way.
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/a', 'a', NULL),
					('100000000000000002', 'https://r.example/b', 'b', 'r.example'),
					('100000000000000003', 'https://r.example/c', 'c', 'r.example')`,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'test')",
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const dismiss = (owner: string, target: string) =>
        sql.exec(
          "INSERT INTO follow_recommendation_mutes (account_id, target_account_id) VALUES (?, ?)",
          owner,
          target,
        );
      dismiss("100000000000000001", "100000000000000002");
      dismiss("100000000000000001", "100000000000000003");
      expect(() => dismiss("100000000000000001", "100000000000000002")).toThrow(/UNIQUE constraint failed/);
      // The owner is a local account, the target a known one.
      expect(() => dismiss("100000000000000002", "100000000000000003")).toThrow(/FOREIGN KEY constraint failed/);
      expect(() => dismiss("100000000000000001", "100000000000000009")).toThrow(/FOREIGN KEY constraint failed/);
      const { created_at } = sql
        .exec<{ created_at: string }>("SELECT created_at FROM follow_recommendation_mutes LIMIT 1")
        .one();
      expect(created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const plan = sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT account_id FROM follow_recommendation_mutes WHERE target_account_id = ?",
          "100000000000000002",
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan).toEqual([
        "SEARCH follow_recommendation_mutes USING COVERING INDEX follow_recommendation_mutes_target (target_account_id=?)",
      ]);
      sql.exec("DELETE FROM accounts WHERE id = '100000000000000003'");
      expect(sql.exec("SELECT target_account_id FROM follow_recommendation_mutes").toArray()).toEqual([
        { target_account_id: "100000000000000002" },
      ]);
    });
  });
});

describe("0051_follow_answer_pairs", () => {
  const NAME = "0051_follow_answer_pairs";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REMOTE = "100000000000000002";
  const answer = (type: string, objectType: string, actor: string) =>
    JSON.stringify({
      activity: {
        type,
        actor: "https://kopje.test/ap/users/a",
        object: { id: "https://r.example/f/1", type: objectType, actor, object: "https://kopje.test/ap/users/a" },
      },
      audience: { followers: false, accounts: [REMOTE] },
    });

  it("tags every Follow answer with its remote pair, exposes their existing rows, and nothing else", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?1, 'https://kopje.test/ap/users/a', 'a', NULL), (?2, 'https://r.example/u', 'u', 'r.example')`,
        LOCAL,
        REMOTE,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        LOCAL,
      );
      const bodies = [
        answer("Accept", "Follow", "https://r.example/u"),
        answer("Reject", "Follow", "https://r.example/u"),
        // Not tagged: a QuoteRequest's answer, another activity, an answer to an actor never stored, and one to a
        // local actor's Follow.
        answer("Accept", "QuoteRequest", "https://r.example/u"),
        '{"activity":{"type":"Create","object":{"type":"Note"}},"audience":{"followers":true,"accounts":[]}}',
        answer("Accept", "Follow", "https://gone.example/u"),
        answer("Accept", "Follow", "https://kopje.test/ap/users/a"),
      ];
      for (const [i, body] of bodies.entries()) {
        sql.exec(
          "INSERT INTO outbound_activities (id, account_id, body, created_at) VALUES (?, ?, ?, 0)",
          i + 1,
          LOCAL,
          body,
        );
        sql.exec(
          `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, next_attempt_at, updated_at)
					VALUES (?, ?, 'https://r.example/inbox', 'https://r.example', ?, 0, 0)`,
          i + 1,
          LOCAL,
          i % 2 === 0 ? "pending" : "gave_up",
        );
      }
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql
          .exec(
            "SELECT o.id, o.follow_pair, d.exposed FROM outbound_activities o JOIN deliveries d ON d.activity_id = o.id ORDER BY o.id",
          )
          .toArray(),
      ).toEqual([
        { id: 1, follow_pair: REMOTE, exposed: 1 },
        { id: 2, follow_pair: REMOTE, exposed: 1 },
        { id: 3, follow_pair: null, exposed: 0 },
        { id: 4, follow_pair: null, exposed: 0 },
        { id: 5, follow_pair: null, exposed: 0 },
        { id: 6, follow_pair: null, exposed: 0 },
      ]);
      expect(() => sql.exec("UPDATE deliveries SET exposed = 2 WHERE id = 1")).toThrow(/CHECK constraint failed/);
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail);
      expect(
        plan(
          `SELECT d.id FROM outbound_activities o INDEXED BY outbound_activities_follow_swept
					CROSS JOIN deliveries d INDEXED BY deliveries_activity ON d.activity_id = o.id
					WHERE o.follow_pair IS NOT NULL AND o.superseded = 1 AND d.state = 'gave_up' ORDER BY o.id LIMIT 500`,
        ),
      ).toEqual([
        "SCAN o USING INDEX outbound_activities_follow_swept",
        "SEARCH d USING INDEX deliveries_activity (activity_id=?)",
      ]);
    });
  });
});

describe("0052_favourite_likes", () => {
  const NAME = "0052_favourite_likes";
  const at = NAMES.indexOf(NAME);

  it("copies nothing: favourites keep their uri; the new table holds each id once, within its bound and cap", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL),
					('100000000000000002', 'https://r.example/u/bob', 'bob', 'r.example')`,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES
					('200000000000000001', 'https://kopje.test/ap/o/1', '100000000000000001', 'public', 'x'),
					('200000000000000002', 'https://kopje.test/ap/o/2', '100000000000000001', 'public', 'x')`,
      );
      sql.exec(
        `INSERT INTO favourites (id, account_id, status_id, uri, created_at) VALUES
					(1, '100000000000000001', '200000000000000002', 'https://kopje.test/ap/users/alice#likes/1', 'x'),
					(2, '100000000000000002', '200000000000000001', 'https://r.example/likes/2', 'x'),
					(3, '100000000000000002', '200000000000000002', 'https://r.example/likes/3', 'x')`,
      );
      const before = sql.exec("SELECT * FROM favourites ORDER BY id").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT * FROM favourites ORDER BY id").toArray()).toEqual(before);
      expect(sql.exec("SELECT count(*) AS n FROM favourite_likes").one().n).toBe(0);
      const planOf = (query: string, ...params: string[]) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
          .toArray()
          .map((row) => row.detail);
      // An Undo's lookup (inbox.ts trackedLike, interactionOf) names favourite_likes_uri: the actor's favourites,
      // any number, are never ranged over.
      expect(
        planOf(
          `SELECT l.id FROM favourite_likes l INDEXED BY favourite_likes_uri
					JOIN favourites f ON f.id = l.favourite_id WHERE l.uri = ? AND f.account_id = ?`,
          "https://r.example/likes/2",
          "100000000000000002",
        ),
      ).toEqual(["SEARCH l USING INDEX favourite_likes_uri (uri=?)", "SEARCH f USING INTEGER PRIMARY KEY (rowid=?)"]);
      // A retained id, the actor's own (inbox.ts retainedLike) and any actor's (like's admission), one seek each.
      expect(
        planOf(
          `SELECT f.id, f.status_id FROM favourites f INDEXED BY favourites_like_uri
					WHERE f.uri = ? AND f.account_id = ? LIMIT 1`,
          "https://r.example/likes/2",
          "100000000000000002",
        ),
      ).toEqual(["SEARCH f USING INDEX favourites_like_uri (uri=? AND account_id=?)"]);
      expect(
        planOf(
          "SELECT 1 FROM favourites INDEXED BY favourites_like_uri WHERE uri = ? LIMIT 1",
          "https://r.example/likes/2",
        ),
      ).toEqual(["SEARCH favourites USING COVERING INDEX favourites_like_uri (uri=?)"]);
      const insert = (favourite: number, uri: string) =>
        sql.exec("INSERT INTO favourite_likes (favourite_id, uri, received_at) VALUES (?, ?, 0)", favourite, uri);
      // Favourite 2 retains its id, which counts: three rows make its four.
      for (let n = 0; n < 3; n++) {
        insert(2, `https://r.example/likes/2-${n}`);
      }
      // The cap, a repeated id (for another favourite too) and an id past ACTIVITY_ID_LIMIT, as an import writes them.
      expect(() => insert(2, "https://r.example/likes/2-x")).toThrow(
        /favourite_likes: more than 4 Like ids for one favourite/,
      );
      expect(() => insert(3, "https://r.example/likes/2-0")).toThrow(/UNIQUE constraint failed: favourite_likes.uri/);
      const long = `https://r.example/likes/${"x".repeat(4097 - "https://r.example/likes/".length)}`;
      expect(() => insert(3, long)).toThrow(/like_id_within_4096_json_bytes/);
      insert(3, long.slice(0, -1));
      // A favourite's delete takes its ids.
      sql.exec("DELETE FROM favourites WHERE id = 2");
      expect(sql.exec("SELECT count(*) AS n FROM favourite_likes WHERE favourite_id = 2").one().n).toBe(0);
    });
  });
});

describe("0053_custom_emoji_snapshots", () => {
  const NAME = "0053_custom_emoji_snapshots";
  const at = NAMES.indexOf(NAME);

  it("keeps every row as it was, with no emoji, then refuses a snapshot past its bound on insert and update", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL),
					('100000000000000002', 'https://r.example/u/bob', 'bob', 'r.example')`,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at) VALUES
					('200000000000000001', 'https://kopje.test/ap/o/1', '100000000000000001', 'public', '<p>a</p>', 'x'),
					('200000000000000002', 'https://r.example/n/2', '100000000000000002', 'public', '<p>b</p>', 'x')`,
      );
      sql.exec(
        `INSERT INTO status_edits (status_id, content, spoiler_text, media_json, created_at)
				VALUES ('200000000000000002', '<p>a</p>', '', '[]', 'x')`,
      );
      const tables = ["accounts", "statuses", "status_edits"] as const;
      const before = tables.map((table) => sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray());
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      tables.forEach((table, i) => {
        expect(sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray()).toEqual(
          before[i]!.map((row) => ({ ...row, emojis: null })),
        );
      });
      const cases = {
        accounts: { key: "id", id: "100000000000000002", at: ACCOUNT_EMOJIS_FULL, past: padded(accountAtCap(), 6145) },
        statuses: { key: "id", id: "200000000000000002", at: STATUS_EMOJIS_FULL, past: padded(statusAtCap(), 12_289) },
        status_edits: {
          key: "status_id",
          id: "200000000000000002",
          at: STATUS_EMOJIS_FULL,
          past: JSON.stringify(statusAtCap(true)),
        },
      };
      for (const [table, c] of Object.entries(cases)) {
        const refused = new RegExp(`${table}: emojis past their stored bound`);
        const update = (value: string | null) =>
          sql.exec(`UPDATE ${table} SET emojis = ? WHERE ${c.key} = ?`, value, c.id);
        expect(() => update(c.past)).toThrow(refused);
        expect(() => update("[]")).toThrow(refused);
        expect(() => update('[["a","javascript:alert(1)"]]')).toThrow(refused);
        update(c.at);
        expect(sql.exec(`SELECT emojis FROM ${table} WHERE ${c.key} = ?`, c.id).one().emojis).toBe(c.at);
        update(null);
        update(c.at);
        // A write that leaves emojis alone does not judge it again.
        sql.exec(`UPDATE ${table} SET rowid = rowid WHERE ${c.key} = ?`, c.id);
      }
      const insertAccount = (id: string, emojis: string) =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, emojis) VALUES (?, ?, 'u', 'r.example', ?)",
          id,
          `https://r.example/u/${id}`,
          emojis,
        );
      expect(() => insertAccount("100000000000000003", cases.accounts.past)).toThrow(/accounts: emojis past/);
      insertAccount("100000000000000003", cases.accounts.at);
      const insertStatus = (id: string, emojis: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, emojis)
					VALUES (?, ?, '100000000000000002', 'public', 'x', ?)`,
          id,
          `https://r.example/n/${id}`,
          emojis,
        );
      expect(() => insertStatus("200000000000000003", cases.statuses.past)).toThrow(/statuses: emojis past/);
      insertStatus("200000000000000003", cases.statuses.at);
      const insertEdit = (emojis: string) =>
        sql.exec(
          `INSERT INTO status_edits (status_id, content, spoiler_text, media_json, created_at, emojis)
					VALUES ('200000000000000003', '', '', '[]', 'x', ?)`,
          emojis,
        );
      expect(() => insertEdit(cases.status_edits.past)).toThrow(/status_edits: emojis past/);
      insertEdit(cases.status_edits.at);
    });
  });

  // Adding the columns rewrites only the schema: what the file reads does not grow with the rows of the tables.
  it("reads no row of the tables", async () => {
    const readFor = async (rows: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        const sql = state.storage.sql;
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(300000000000000000 + i AS TEXT),
						'https://r.example/u/' || i, 'u' || i, 'r.example' FROM n`,
          rows,
        );
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					SELECT CAST(CAST(id AS INTEGER) + 100000000000000000 AS TEXT), uri || '/s', id, 'public', '<p>x</p>', 'x'
					FROM accounts WHERE domain IS NOT NULL`,
        );
        sql.exec(
          `INSERT INTO status_edits (status_id, content, spoiler_text, media_json, created_at)
					SELECT id, '<p>x</p>', '', '[]', 'x' FROM statuses`,
        );
        expect(sql.exec("SELECT count(*) AS n FROM status_edits").one().n).toBe(rows);
        let read = 0;
        for (const statement of (MIGRATIONS[at]?.sql ?? "").split("\n\n").filter((part) => !part.startsWith("--"))) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
        }
        return read;
      });
    };
    expect(await readFor(10_000)).toBe(await readFor(1));
  });
});

describe("0054_remote_reports", () => {
  const NAME = "0054_remote_reports";
  const at = NAMES.indexOf(NAME);
  const BEFORE = MIGRATIONS.slice(0, at);
  const WITH = MIGRATIONS.slice(0, at + 1);
  const ADMIN = "100000000000000001";
  const FORMER = "100000000000000002";
  const CAROL = "100000000000000003";
  const DAN = "100000000000000004";

  // Two local accounts (the admin and a former admin), two remote ones, and `reports` reports by the admin, each with
  // its admin.report for both admins and two pushes of the first.
  function seed(sql: SqlStorage, reports = 4): void {
    sql.exec(
      `INSERT INTO accounts (id, uri, username, domain) VALUES
				(?1, 'https://kopje.test/ap/users/admin', 'admin', NULL),
				(?2, 'https://kopje.test/ap/users/former', 'former', NULL),
				(?3, 'https://r.example/users/carol', 'carol', 'r.example'),
				(?4, 'https://r.example/users/dan', 'dan', 'r.example')`,
      ADMIN,
      FORMER,
      CAROL,
      DAN,
    );
    sql.exec(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			VALUES (?1, 'a@x', X'00', X'00', 'k'), (?2, 'f@x', X'00', X'00', 'k')`,
      ADMIN,
      FORMER,
    );
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO reports (id, account_id, target_account_id, status_ids, comment, category, rule_ids, forwarded, uri,
				created_at, action_taken_at, action_taken_by_account_id, assigned_account_id, updated_at, last_action_id)
			SELECT i, CASE i % 2 WHEN 0 THEN ?2 ELSE ?3 END, CASE i % 3 WHEN 0 THEN ?4 ELSE ?5 END, '["1","2"]',
				printf('%.*c', 1000, 'c'), CASE i % 2 WHEN 0 THEN 'violation' ELSE 'spam' END,
				CASE i % 2 WHEN 0 THEN '["1"]' END, i % 2, 'https://kopje.test/actor#reports/' || i, 'x',
				CASE WHEN i % 4 = 0 THEN 'y' END, CASE WHEN i % 4 = 0 THEN ?2 END, CASE WHEN i % 5 = 0 THEN ?3 END,
				CASE WHEN i % 4 = 0 THEN 'z' END, CASE WHEN i % 4 = 0 THEN i END
			FROM n WHERE ?1 > 0`,
      reports,
      ADMIN,
      FORMER,
      CAROL,
      DAN,
    );
    sql.exec(
      `INSERT INTO notifications (account_id, type, from_account_id, report_id, group_key, filtered)
			SELECT l.account_id, 'admin.report', r.account_id, r.id, 'ungrouped-' || r.id, r.id % 2
			FROM reports r CROSS JOIN local_accounts l WHERE r.account_id <> l.account_id OR r.id % 3 = 0`,
    );
    sql.exec(
      "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?1, 'follow', ?2), (?1, 'mention', ?3)",
      ADMIN,
      CAROL,
      DAN,
    );
    sql.exec("INSERT INTO notification_clears (account_id, max_id) VALUES (?, 1)", FORMER);
    sql.exec("INSERT INTO notification_dismissals (account_id, group_key, max_id) VALUES (?, 'ungrouped-2', 9)", ADMIN);
    sql.exec(
      "INSERT INTO oauth_clients (id, secret, name, redirect_uris) VALUES ('c', 's', 'c', 'urn:ietf:wg:oauth:2.0:oob')",
    );
    sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES ('t1', 'access', 'c', ?1, 'push'), ('t2', 'access', 'c', ?1, 'push')",
      ADMIN,
    );
    sql.exec(
      "INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth) VALUES ('t1', 'https://p/1', 'p', 'a'), ('t2', 'https://p/2', 'p', 'a')",
    );
    sql.exec(
      `INSERT INTO push_deliveries (subscription_id, notification_id, next_attempt_at, updated_at)
			SELECT p.id, n.id, 0, 0 FROM push_subscriptions p
			JOIN (SELECT min(id) AS id FROM notifications WHERE report_id IS NOT NULL) n ON n.id IS NOT NULL`,
    );
  }

  const snapshot = (sql: SqlStorage) => ({
    reports: sql.exec("SELECT * FROM reports ORDER BY id").toArray(),
    notifications: sql.exec("SELECT * FROM notifications ORDER BY id").toArray(),
    pushes: sql.exec("SELECT * FROM push_deliveries ORDER BY id").toArray(),
    clears: sql.exec("SELECT * FROM notification_clears").toArray(),
    dismissals: sql.exec("SELECT * FROM notification_dismissals").toArray(),
  });
  const leftovers = (sql: SqlStorage) => ({
    tags: sql.exec("SELECT count(*) AS n FROM notifications WHERE type GLOB 'admin.report#*'").one().n,
    tables: sql.exec("SELECT name FROM sqlite_schema WHERE name GLOB 'reports_0054*'").toArray(),
  });
  // A fresh Store upgraded to the file before 0054, seeded with 4 reports.
  const withSeeded = (step: (sql: SqlStorage, state: DurableObjectState) => Promise<void>) =>
    runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 4);
      await step(sql, state);
    });

  const sequence = (sql: SqlStorage) =>
    sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'reports'").toArray()[0]?.seq ?? null;

  it("keeps every report, notification, push and id, and rebuilds the table for remote reporters", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 12);
      const before = snapshot(sql);
      expect(before.notifications.length).toBeGreaterThan(12);
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true, applied: [NAME] });
      expect(snapshot(sql)).toEqual(before);
      expect(leftovers(sql)).toEqual({ tags: 0, tables: [] });
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
      expect(
        sql
          .exec<{ table: string; from: string }>('SELECT "table", "from" FROM pragma_foreign_key_list(?)', "reports")
          .toArray()
          .map((key) => `${key.from}>${key.table}`)
          .toSorted(),
      ).toEqual([
        "account_id>accounts",
        "action_taken_by_account_id>local_accounts",
        "assigned_account_id>local_accounts",
        "target_account_id>accounts",
      ]);
      expect(
        sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'reports' ORDER BY name",
          )
          .toArray()
          .map((row) => row.name),
      ).toEqual([
        "reports_account_state",
        "reports_action_taken_by",
        "reports_assigned",
        "reports_pair_state",
        "reports_state",
        "reports_target_state",
        "sqlite_autoindex_reports_1",
      ]);
      expect(sequence(sql)).toBe(12);
      // A report's delete still takes its notifications and their pushes.
      sql.exec(
        "DELETE FROM reports WHERE id = (SELECT report_id FROM push_deliveries d JOIN notifications n ON n.id = d.notification_id LIMIT 1)",
      );
      expect(sql.exec("SELECT count(*) AS n FROM push_deliveries").one().n).toBe(0);
      // A remote reporter; one report per Flag id and account; the uri within 4,096 JSON-escaped bytes.
      const insert = (uri: string, target = ADMIN) =>
        sql.exec(
          "INSERT INTO reports (account_id, target_account_id, uri, created_at) VALUES (?, ?, ?, 'x')",
          CAROL,
          target,
          uri,
        );
      insert("https://r.example/flags/1");
      insert("https://r.example/flags/1", FORMER);
      expect(() => insert("https://r.example/flags/1")).toThrow(
        /UNIQUE constraint failed: reports.uri, reports.target_account_id/,
      );
      const prefix = "https://r.example/flags/";
      const units = Math.floor((4096 - prefix.length) / 6);
      const at4096 = prefix + "a".repeat(4096 - prefix.length - 6 * units) + "\u0001".repeat(units);
      expect(withinIdentityBound(at4096, ACTIVITY_ID_LIMIT)).toBe(true);
      insert(at4096);
      expect(() => insert(`${at4096}x`)).toThrow(/report_uri_within_4096_json_bytes/);
      expect(withinIdentityBound(`${at4096}x`, ACTIVITY_ID_LIMIT)).toBe(false);
      // Ids are never given twice: the next is above the deleted one.
      expect(sql.exec("SELECT max(id) AS id FROM reports").one().id).toBe(15);
    });
  });

  it.each([
    ["a log Report target", 9, 3, 3, 9],
    ["a local job bound", 3, 9, 3, 9],
    ["a remote job bound", 3, 3, 9, 9],
    ["only the live reports", 3, 3, 3, 4],
  ])("starts the id counter above %s", async (_name, logged, local, remote, expected) => {
    await withSeeded(async (sql, state) => {
      sql.exec(
        "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', ?, 'x'), ('access', 'x', 'Report', 'not-a-number', 'x'), ('access', 'x', 'Account', '99', 'x')",
        String(logged),
      );
      sql.exec(
        "INSERT INTO moderation_jobs (kind, account_id, generation, report_bound, phase) VALUES ('suspension', ?, 1, ?, 'reports')",
        ADMIN,
        local,
      );
      sql.exec(
        `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, report_bound, phase)
				VALUES ('account', ?, 'account', 0, ?, 'reports'), ('domain', '', 'domain', 0, NULL, 'clear')`,
        CAROL,
        remote,
      );
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true });
      expect(sequence(sql)).toBe(expected);
      sql.exec(
        "INSERT INTO reports (account_id, target_account_id, uri, created_at) VALUES (?, ?, 'u:new', 'x')",
        CAROL,
        ADMIN,
      );
      expect(sql.exec("SELECT id FROM reports WHERE uri = 'u:new'").one().id).toBe(expected + 1);
    });
  });

  // A log target names a report when it spells a signed 64-bit integer (leading zeros allowed); anything else is
  // skipped, and an id past the integer range cannot be a report's.
  it.each([
    ["18 digits, the last that leaves room", "999999999999999998", 999999999999999998n],
    ["leading zeros", "0000000000000000000009", 9n],
    ["past the largest id", "9223372036854775808", 4n],
    ["digits and more", "12a", 4n],
    ["an empty id", "", 4n],
  ])("reads a log Report target of %s", async (_name, target, expected) => {
    await withSeeded(async (sql, state) => {
      sql.exec(
        "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', ?, 'x')",
        target,
      );
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true });
      const seq = sql
        .exec<{ seq: string }>("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name = 'reports'")
        .one().seq;
      expect(BigInt(seq)).toBe(expected);
    });
  });

  // A next report id past 18 digits could not be read by id (reportRow) nor linked: the upgrade is held first.
  it.each([
    [
      "a log target of 999999999999999999",
      "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', '999999999999999999', 'x')",
    ],
    [
      "a 19-digit log target",
      "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', '1000000000000000000', 'x')",
    ],
    [
      "the largest log target",
      "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', '09223372036854775807', 'x')",
    ],
    [
      "a local job bound",
      `INSERT INTO moderation_jobs (kind, account_id, generation, report_bound, phase) VALUES ('suspension', '${ADMIN}', 1, 999999999999999999, 'reports')`,
    ],
    [
      "a remote job bound",
      `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, report_bound, phase) VALUES ('account', '${CAROL}', 'account', 0, 1000000000000000000, 'out')`,
    ],
    [
      "a live report",
      `INSERT INTO reports (id, account_id, target_account_id, uri, created_at) VALUES (999999999999999999, '${ADMIN}', '${CAROL}', 'u:last', 'x')`,
    ],
  ])("holds the upgrade, writing nothing, for %s", async (_name, statement) => {
    await withSeeded(async (sql, state) => {
      sql.exec(statement);
      const before = snapshot(sql);
      const k = kernel(state, WITH);
      const result = await upgradeAll(k);
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(JSON.stringify(result)).toMatch(/report_ids_within_18_digits/);
      expect(snapshot(sql)).toEqual(before);
      expect(leftovers(sql)).toEqual({ tags: 0, tables: [] });
      expect(bookkeeping(sql).map((m) => m.name)).not.toContain(NAME);
      expect(await k.health(BUILD)).toMatchObject({ readonly: true, hold: "upgrade-failed" });
    });
  });

  // A counter seeded near the end of the 18-digit range still gives a remote report the admin reads and resolves.
  it("refuses a Flag past the last 18-digit id whole, and files, shows and resolves one at it", async () => {
    await withSeeded(async (sql, state) => {
      sql.exec(
        "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', '999999999999999998', 'x')",
      );
      // Through every migration: the admin's reads below are the current code's, which read later columns too.
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('admin_email', 'a@x')");
      sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES ('admin-token', 'access', 'c', ?, 'admin:read admin:write')",
        ADMIN,
      );
      const db = new Db(sql);
      const flag = (id: string, objects: string[]) =>
        state.storage.transactionSync(() =>
          fileRemoteReports(db, { id: CAROL, domain: "r.example" }, { id, objects, content: "x" }, NOW),
        );
      const users = (...names: string[]) => names.map((name) => `https://kopje.test/ap/users/${name}`);
      const before = { ...snapshot(sql), sequence: sequence(sql) };
      // Two new reports need two ids, and only one is left: the second insert fails its CHECK, and the whole Flag
      // with it (its first report and both notifications included).
      expect(() => flag("https://r.example/flags/two", users("admin", "former"))).toThrow(/report_id_within_18_digits/);
      expect({ ...snapshot(sql), sequence: sequence(sql) }).toEqual(before);
      expect(flag("https://r.example/flags/last", users("former"))).toEqual({ filed: true, reason: "reported" });
      const id = sql
        .exec<{ id: string }>("SELECT CAST(id AS TEXT) AS id FROM reports WHERE uri = 'https://r.example/flags/last'")
        .one().id;
      expect(id).toBe("999999999999999999");
      const present = { origin: "https://kopje.test" };
      const read = { tokenHash: "admin-token", scope: "admin:read:reports", now: NOW } as const;
      expect(getAdminReport.run(sql, { credential: read, id, present })).toMatchObject({
        status: "ok",
        value: { status: "ok", report: { id, account: { id: CAROL } } },
      });
      const write = { tokenHash: "admin-token", scope: "admin:write:reports", now: NOW } as const;
      expect(actOnReport.run(sql, { credential: write, id, action: "resolve", present })).toMatchObject({
        status: "ok",
        value: { status: "ok", report: { id, action_taken: true } },
      });
      // The ids are used up: a further report is refused whole.
      const after = snapshot(sql);
      expect(() => flag("https://r.example/flags/more", users("admin"))).toThrow(/report_id_within_18_digits/);
      expect(snapshot(sql)).toEqual(after);
    });
  });

  it("fails before any write when a local account holds a notification type in the tag range", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 3);
      sql.exec(
        "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'admin.report#2', ?)",
        ADMIN,
        CAROL,
      );
      const before = snapshot(sql);
      const result = await upgradeAll(kernel(state, WITH));
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(JSON.stringify(result)).toMatch(/report_notifications_are_admin_reports/);
      expect(snapshot(sql)).toEqual(before);
    });
  });

  it("starts the counter above a deleted report the log alone still names, and at 1 with nothing", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 2);
      sql.exec(
        "INSERT INTO admin_actions (actor, action, target_type, target_id, created_at) VALUES ('access', 'resolve', 'Report', '2', 'x')",
      );
      sql.exec("DELETE FROM reports WHERE id = 2");
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true });
      expect(sequence(sql)).toBe(2);
    });
    const empty = freshStore();
    await runInDurableObject(empty, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true });
      expect(sequence(sql)).toBeNull();
      seed(sql, 0);
      sql.exec(
        "INSERT INTO reports (account_id, target_account_id, uri, created_at) VALUES (?, ?, 'u:1', 'x')",
        CAROL,
        ADMIN,
      );
      expect(sql.exec("SELECT id FROM reports").one().id).toBe(1);
    });
  });

  it("rolls the whole file back when the copy fails after the detach, stays held, and applies on retry", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 6);
      sql.exec("UPDATE reports SET comment = printf('%.*c', 5001, 'c') WHERE id = 3");
      const before = snapshot(sql);
      const k = kernel(state, WITH);
      expect(await upgradeAll(k)).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(snapshot(sql)).toEqual(before);
      expect(leftovers(sql)).toEqual({ tags: 0, tables: [] });
      expect(bookkeeping(sql).map((m) => m.name)).not.toContain(NAME);
      expect(await k.health(BUILD)).toMatchObject({ readonly: true, hold: "upgrade-failed" });
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: false, detail: "held" });
      sql.exec("UPDATE reports SET comment = 'short' WHERE id = 3");
      expect(await kernel(state, WITH).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT count(*) AS n FROM reports").one().n).toBe(6);
    });
  });

  it("keeps the new schema when verification fails after the commit, held; a retry verifies only", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 6);
      const before = snapshot(sql);
      const failing = kernel(state, WITH, {
        inject: (phase) => {
          if (phase === "verify") {
            throw new Error("injected verify failure");
          }
        },
      });
      expect(await upgradeAll(failing)).toMatchObject({ ok: false, reason: "verify-failed" });
      expect(bookkeeping(sql).map((m) => m.name)).toContain(NAME);
      expect(snapshot(sql)).toEqual(before);
      expect(sql.exec("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'reports_pair_state'").one().n).toBe(1);
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: false, detail: "held" });
      expect(await kernel(state, WITH).retryUpgrade(BUILD)).toEqual({ ok: true, done: false });
      expect(await upgradeAll(kernel(state, WITH))).toMatchObject({ ok: true, applied: [] });
      expect(sequence(sql)).toBe(6);
    });
  });

  it("fails before any write on a report notification of another type", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      seed(sql, 3);
      sql.exec(
        "UPDATE notifications SET type = 'mention' WHERE id = (SELECT min(id) FROM notifications WHERE report_id IS NOT NULL)",
      );
      const before = snapshot(sql);
      const result = await upgradeAll(kernel(state, WITH));
      expect(result).toMatchObject({ ok: false, reason: "upgrade-failed" });
      expect(JSON.stringify(result)).toMatch(/report_notifications_are_admin_reports/);
      expect(snapshot(sql)).toEqual(before);
    });
  });

  it("detaches through notifications_report and relinks through notifications_natural", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, BEFORE))).toMatchObject({ ok: true });
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail)
          .join(" | ");
      expect(
        plan(
          "UPDATE notifications SET type = 'admin.report#' || report_id, report_id = NULL WHERE report_id IS NOT NULL",
        ),
      ).toMatch(/notifications_report/);
      expect(
        plan(
          `UPDATE notifications SET report_id = CAST(substr(type, 14) AS INTEGER), type = 'admin.report'
					WHERE account_id IN (SELECT account_id FROM local_accounts) AND type > 'admin.report#' AND type < 'admin.report$'`,
        ),
      ).toMatch(/notifications_natural \(account_id=\? AND type>\? AND type<\?\)/);
    });
  });

  // The rows read grow with the reports and their notifications, and not with the other notifications.
  it("reads the reports and their notifications, and not the other notifications", async () => {
    const measure = async (reports: number, others: number) => {
      const store = freshStore();
      return runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, BEFORE));
        seed(sql, reports);
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					SELECT CAST(500000000000000000 + i AS TEXT), 'https://r.example/s/' || i, ?2, 'public', 'x' FROM n`,
          others,
          CAROL,
        );
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, status_id)
					SELECT ?1, 'mention', account_id, id FROM statuses`,
          ADMIN,
        );
        const cursor = sql.exec(MIGRATIONS[at]?.sql ?? "");
        cursor.toArray();
        return cursor.rowsRead;
      });
    };
    const base = await measure(100, 0);
    expect(Math.abs((await measure(100, 2_000)) - base)).toBeLessThanOrEqual(2);
    const some = (await measure(1_100, 0)) - base;
    const twice = (await measure(2_100, 0)) - base;
    expect(Math.abs(twice - 2 * some)).toBeLessThanOrEqual(0.02 * some);
  }, 120_000);
});

describe("0055_local_custom_emojis", () => {
  const NAME = "0055_local_custom_emojis";
  const at = NAMES.indexOf(NAME);
  const ALICE = "100000000000000001";
  const REMOTE = "100000000000000002";
  const META = '{"original":{"width":1024,"height":1024},"small":{"width":640,"height":640}}';

  it("repeats the bounds of emoji-image.ts and stored-bounds.ts in its literals", () => {
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect([EMOJI_EDGE_LIMIT, MAX_ENABLED_EMOJIS, EMOJI_CATEGORY_LENGTH, EMOJI_CATEGORY_BYTES]).toEqual([
      1024, 1000, 64, 256,
    ]);
    expect(sql).toContain(`BETWEEN 1 AND ${EMOJI_EDGE_LIMIT}`);
    expect(sql).toContain(`>= ${MAX_ENABLED_EMOJIS}`);
    expect(sql).toContain(`length(category) <= ${EMOJI_CATEGORY_LENGTH}`);
    expect(sql).toContain(`BETWEEN 1 AND ${EMOJI_CATEGORY_BYTES}`);
    expect(sql).toContain(`m.content_type IN (${EMOJI_SERVED_TYPES.map((t) => `'${t}'`).join(", ")})`);
    expect(sql).toContain("shortcode NOT GLOB '*[^A-Za-z0-9_]*'");
    expect(sql).toContain("BETWEEN 2 AND 128");
    expect(LOCAL_EMOJI_SHORTCODE.source).toBe("^[A-Za-z0-9_]{2,128}$");
    // Not in the file, but the limits it names: the Worker's checks (platform/emoji-image.ts).
    expect([EMOJI_IMAGE_LIMIT, EMOJI_PREVIEW_LIMIT, EMOJI_INPUT_TYPES]).toEqual([
      262_144,
      524_288,
      ["image/png", "image/gif", "image/webp"],
    ]);
  });

  it("keeps every row as it was, then holds every CHECK and trigger at its bound", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?, 'https://kopje.test/ap/users/alice', 'alice', NULL), (?, 'https://r.example/u/bob', 'bob', 'r.example')`,
        ALICE,
        REMOTE,
      );
      let n = 0;
      const media = (overrides: Record<string, string | number | null> = {}): string => {
        const id = String(300_000_000_000_000_000n + BigInt(++n));
        const row = {
          id,
          account_id: ALICE,
          type: "image",
          url: `https://kopje.test/media/tok${String(n).padStart(29, "0")}/full.png`,
          file_token: `tok${String(n).padStart(29, "0")}`,
          content_type: "image/png",
          meta: META,
          processed: 1,
          gc_at: null,
          status_id: null,
          ...overrides,
        };
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO media_attachments (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
        return id;
      };
      const kept = media();
      const before = sql.exec("SELECT * FROM media_attachments ORDER BY rowid").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT * FROM media_attachments ORDER BY rowid").toArray()).toEqual(before);
      const insert = (id: string, values: Record<string, string | number | null> = {}) => {
        const row = { id, shortcode: "blob", created_at: "2026-10-12T00:00:00.000Z", ...values };
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO custom_emojis (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
      };
      const remove = (id: string) => sql.exec("DELETE FROM custom_emojis WHERE id = ?", id);
      // Shortcodes: 2 and 128 ASCII characters; 1, 129, '+', '-', non-ASCII and a NUL refused.
      for (const shortcode of ["ab", "x".repeat(128), "A_9"]) {
        insert(kept, { shortcode });
        remove(kept);
      }
      for (const shortcode of ["a", "x".repeat(129), "a+b", "a-b", "aé", "ab\u0000", "\u0000ab", "a b"]) {
        expect(() => insert(kept, { shortcode })).toThrow(/custom_emoji_shortcode_2_to_128_ascii/);
      }
      expect(() => insert(kept, { shortcode: 12 })).toThrow(/custom_emoji_shortcode/);
      // Categories: 64 four-byte code points (256 bytes) and 64 three-byte ones; 65 code points, 257 bytes, NUL,
      // U+0001, U+001F and DEL refused; empty refused (NULL is none).
      for (const category of ["\u{1F600}".repeat(64), "日".repeat(64), "a", null]) {
        insert(kept, { category });
        remove(kept);
      }
      for (const category of [
        "日".repeat(65),
        "a".repeat(257),
        "a\u0000",
        "\u0000",
        "a\u0001",
        "a\u001f",
        "a\u007f",
        "",
      ]) {
        expect(() => insert(kept, { category })).toThrow(/custom_emoji_category_within_256_bytes/);
      }
      // Stored bytes only: lone surrogate bytes are 64 SQLite characters and 192 bytes, so the CHECK passes them.
      sql.exec(
        `INSERT INTO custom_emojis (id, shortcode, category, created_at)
				VALUES (?, 'blob', CAST(X'${"EDA080".repeat(64)}' AS TEXT), '2026-10-12T00:00:00.000Z')`,
        kept,
      );
      remove(kept);
      // Ids, flags and times.
      for (const id of ["1", `${kept}0`, kept.replace("3", "x")]) {
        expect(() => insert(id)).toThrow(/custom_emoji_id_is_a_snowflake|FOREIGN KEY|kept local upload/);
      }
      for (const flags of [{ disabled: 2 }, { visible_in_picker: -1 }, { disabled: null }] as Record<
        string,
        number | null
      >[]) {
        expect(() => insert(kept, flags)).toThrow(/custom_emoji_flags|NOT NULL/);
      }
      insert(kept, { created_at: "2026-10-12T23:59:59.999Z" });
      remove(kept);
      // strftime keeps hour 24, which Temporal.Instant.from (the actor's Emoji tags) refuses.
      for (const created_at of [
        "2026-10-12T00:00:00Z",
        "2026-10-12 00:00:00.000Z",
        "2026-13-12T00:00:00.000Z",
        "2026-10-12T24:00:00.000Z",
        "2026-10-12T24:01:00.000Z",
        "x",
      ]) {
        expect(() => insert(kept, { created_at })).toThrow(/custom_emoji_created_at_iso/);
      }
      // The image: a kept, complete, unattached local upload served as PNG or WebP within the recorded edges.
      const refused = /custom_emojis: the image is not a kept local upload within the emoji limits/;
      const cases: Record<string, Record<string, string | number | null>> = {
        remote: { account_id: REMOTE },
        unprocessed: { processed: 0 },
        reservation: { url: "" },
        doomed: { gc_at: "2026-10-12T00:00:00.000Z" },
        jpeg: { content_type: "image/jpeg", url: "https://kopje.test/media/x/full.jpg" },
        untokened: { file_token: null },
        "no meta": { meta: null },
        "no edges": { meta: '{"small":{"width":1,"height":1}}' },
        "real edges": { meta: '{"original":{"width":64.0,"height":64}}' },
        "text edges": { meta: '{"original":{"width":"64","height":64}}' },
        "1025 wide": { meta: '{"original":{"width":1025,"height":1}}' },
        "1025 tall": { meta: '{"original":{"width":1,"height":1025}}' },
        "0 wide": { meta: '{"original":{"width":0,"height":1}}' },
      };
      for (const [label, overrides] of Object.entries(cases)) {
        expect(() => insert(media(overrides)), label).toThrow(refused);
      }
      const attached = media();
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				VALUES ('400000000000000001', 'https://kopje.test/ap/o/1', ?, 'public', 'x')`,
        ALICE,
      );
      sql.exec("UPDATE media_attachments SET status_id = '400000000000000001' WHERE id = ?", attached);
      expect(() => insert(attached)).toThrow(refused);
      expect(() => insert("399999999999999999")).toThrow(refused);
      insert(media({ meta: '{"original":{"width":1024,"height":1}}', content_type: "image/webp" }));
      // One enabled emoji per shortcode; a disabled one may share it.
      expect(() => insert(media())).toThrow(/UNIQUE constraint failed: custom_emojis.shortcode/);
      insert(media(), { disabled: 1 });
      // The id, shortcode and time never change; the flags and category may.
      const id = sql.exec<{ id: string }>("SELECT id FROM custom_emojis WHERE disabled = 0").one().id;
      const immutable = /custom_emojis: an emoji's id, shortcode and time never change/;
      expect(() => sql.exec("UPDATE custom_emojis SET shortcode = 'other' WHERE id = ?", id)).toThrow(immutable);
      expect(() =>
        sql.exec("UPDATE custom_emojis SET created_at = '2026-10-13T00:00:00.000Z' WHERE id = ?", id),
      ).toThrow(immutable);
      expect(() => sql.exec("UPDATE custom_emojis SET id = ? WHERE id = ?", kept, id)).toThrow(immutable);
      sql.exec("UPDATE custom_emojis SET category = 'c', visible_in_picker = 0 WHERE id = ?", id);
      // The image of an emoji is never deleted: its row's delete fails on the foreign key.
      expect(() => sql.exec("DELETE FROM media_attachments WHERE id = ?", id)).toThrow(/FOREIGN KEY constraint failed/);
    });
  });

  it("holds at most 1,000 enabled emoji, on insert and on enabling, disabled ones uncounted", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')",
        ALICE,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1002)
				INSERT INTO media_attachments (id, account_id, type, url, file_token, content_type, meta, processed)
				SELECT CAST(300000000000000000 + i AS TEXT), ?, 'image', 'https://kopje.test/media/t' || i || '/full.png',
					printf('tok%029d', i), 'image/png', ?, 1 FROM n`,
        ALICE,
        META,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
				INSERT INTO custom_emojis (id, shortcode, created_at)
				SELECT CAST(300000000000000000 + i AS TEXT), 'e' || i, '2026-10-12T00:00:00.000Z' FROM n`,
      );
      const insert = (i: number, disabled: number) =>
        sql.exec(
          "INSERT INTO custom_emojis (id, shortcode, disabled, created_at) VALUES (?, ?, ?, '2026-10-12T00:00:00.000Z')",
          String(300_000_000_000_000_000n + BigInt(i)),
          `e${i}`,
          disabled,
        );
      insert(1000, 0);
      const over = /custom_emojis: more than 1000 enabled/;
      expect(() => insert(1001, 0)).toThrow(over);
      insert(1001, 1);
      expect(() => sql.exec("UPDATE custom_emojis SET disabled = 0 WHERE shortcode = 'e1001'")).toThrow(over);
      sql.exec("UPDATE custom_emojis SET disabled = 1 WHERE shortcode = 'e1'");
      sql.exec("UPDATE custom_emojis SET disabled = 0 WHERE shortcode = 'e1001'");
      // A write that leaves `disabled` as it is, or keeps an enabled emoji enabled, is not judged.
      sql.exec("UPDATE custom_emojis SET disabled = 0 WHERE shortcode = 'e2'");
      expect(sql.exec("SELECT count(*) AS n FROM custom_emojis WHERE disabled = 0").one().n).toBe(1000);
    });
  });
});

describe("0056_announcements", () => {
  const NAME = "0056_announcements";
  const at = NAMES.indexOf(NAME);
  const ALICE = "100000000000000001";
  const BOB = "100000000000000002";
  const T = "2026-10-12T00:00:00.000Z";
  const JOURNAL_OBJECTS = [
    "stream_notification_inserted",
    "stream_status_inserted",
    "stream_status_edited",
    "stream_conversation_changed",
    "stream_events_conversation",
  ];
  const objects = (sql: SqlStorage) =>
    sql
      .exec<{ type: string; name: string; tbl_name: string; sql: string }>(
        `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN (${JOURNAL_OBJECTS.map(() => "?").join(", ")})
				ORDER BY name`,
        ...JOURNAL_OBJECTS,
      )
      .toArray();

  it("repeats the bounds of stored-bounds.ts in its literals", () => {
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect([ANNOUNCEMENT_TEXT_BYTES, MAX_ANNOUNCEMENTS, MAX_LIVE_ANNOUNCEMENTS, REACTION_NAME_BYTES]).toEqual([
      10_000, 1000, 16, 128,
    ]);
    expect(MAX_REACTION_NAMES).toBe(8);
    expect(sql).toContain(`length(CAST(text AS BLOB)) BETWEEN 1 AND ${ANNOUNCEMENT_TEXT_BYTES}`);
    expect(sql).toContain(`(SELECT count(*) FROM announcements) >= ${MAX_ANNOUNCEMENTS}`);
    expect(sql.match(new RegExp(`IS NOT NULL\\) >= ${MAX_LIVE_ANNOUNCEMENTS}\\n`, "g"))).toHaveLength(2);
    expect(sql).toContain(`length(CAST(name AS BLOB)) BETWEEN 1 AND ${REACTION_NAME_BYTES}`);
    expect(sql).toContain(`WHERE announcement_id = NEW.announcement_id) >= ${MAX_REACTION_NAMES}`);
    // workerd refuses a LIKE or GLOB pattern over 50 bytes.
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("rebuilds the journal with its rows, ids, cursor, triggers and index, and journals as before", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const before = objects(sql);
      expect(before.map((o) => o.name)).toEqual([...JOURNAL_OBJECTS].toSorted());
      sql.exec(
        `INSERT INTO stream_events (id, kind, subject, created_at) VALUES
					(7, 'status', '1', ?1), (9, 'conversation', ?2, ?1), (4103, 'notification', '5', ?1)`,
        T,
        ALICE,
      );
      sql.exec("UPDATE stream_cursor SET event_id = 9, account_id = ? WHERE id = 1", ALICE);
      const rows = sql.exec("SELECT * FROM stream_events ORDER BY id").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT * FROM stream_events ORDER BY id").toArray()).toEqual(rows);
      expect(sql.exec("SELECT event_id, account_id FROM stream_cursor").toArray()).toEqual([
        { event_id: 9, account_id: ALICE },
      ]);
      // Byte for byte, as 0032_streaming_lists and 0035_streaming_public made them.
      expect(objects(sql)).toEqual(before);
      // The new kinds; an unknown one is refused; the next id follows the highest.
      sql.exec("DELETE FROM stream_events WHERE id = 4103");
      for (const kind of ["announcement", "announcement_reaction"]) {
        sql.exec("INSERT INTO stream_events (kind, subject, created_at) VALUES (?, ?, ?)", kind, "1", T);
      }
      expect(() =>
        sql.exec("INSERT INTO stream_events (kind, subject, created_at) VALUES ('announcement.delete', '1', ?)", T),
      ).toThrow(/CHECK constraint failed/);
      // Statuses, edits and notifications still journal for a `user` listener.
      sql.exec(
        `INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice')`,
        ALICE,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        ALICE,
      );
      sql.exec("INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", ALICE);
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES ('300000000000000001', 'https://kopje.test/ap/o/1', ?, 'public', '<p>x</p>', ?)`,
        ALICE,
        T,
      );
      sql.exec("UPDATE statuses SET edited_at = '2026-10-12T01:00:00.000Z'");
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'mention', ?)", ALICE, ALICE);
      expect(
        sql
          .exec("SELECT id, kind FROM stream_events WHERE id > 9 ORDER BY id")
          .toArray()
          .map((r) => r.kind),
      ).toEqual(["announcement", "announcement_reaction", "status", "edit", "notification"]);
      expect(sql.exec<{ id: number }>("SELECT min(id) AS id FROM stream_events WHERE id > 9").one().id).toBe(10);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  // A migrated Store with two local accounts and an enabled custom emoji `blob` (id EMOJI).
  const EMOJI = "300000000000000001";
  async function migrated(state: DurableObjectState) {
    const sql = state.storage.sql;
    await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
    for (const [id, name] of [
      [ALICE, "alice"],
      [BOB, "bob"],
    ] as const) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
        id,
        `https://kopje.test/ap/users/${name}`,
        name,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')",
        id,
        `${name}@example.com`,
      );
    }
    sql.exec(
      `INSERT INTO media_attachments (id, account_id, type, url, file_token, content_type, meta, processed)
			VALUES (?, ?, 'image', 'https://kopje.test/media/t/full.png', 't', 'image/png',
				'{"original":{"width":1,"height":1}}', 1)`,
      EMOJI,
      ALICE,
    );
    sql.exec("INSERT INTO custom_emojis (id, shortcode, created_at) VALUES (?, 'blob', ?)", EMOJI, T);
    return sql;
  }

  const announcementId = (n: number) => String(200_000_000_000_000_000n + BigInt(n));

  function inserter(sql: SqlStorage) {
    let n = 0;
    return (values: Record<string, string | number | null> = {}) => {
      const row = { id: announcementId(++n), text: "hello", created_at: T, updated_at: T, ...values };
      const columns = Object.keys(row);
      sql.exec(
        `INSERT INTO announcements (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...Object.values(row),
      );
      return row.id;
    };
  }

  it("holds the text, times, range, flags and publication at their bounds", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state);
      const insert = inserter(sql);
      const remove = (id: string) => sql.exec("DELETE FROM announcements WHERE id = ?", id);
      // Text: 10,000 bytes (one- and four-byte characters), 10,001 refused, NUL anywhere, ASCII blank.
      for (const text of ["x".repeat(10_000), "\u{1F600}".repeat(2500), " a ", "　"]) {
        remove(insert({ text }));
      }
      for (const text of [
        "x".repeat(10_001),
        "\u{1F600}".repeat(2500) + "x",
        "a\u0000",
        "\u0000a",
        "",
        " \t\n\r\v\f",
      ]) {
        expect(() => insert({ text })).toThrow(/announcement_text_within_10000_bytes/);
      }
      expect(() =>
        sql.exec(
          "INSERT INTO announcements (id, text, created_at, updated_at) VALUES (?, X'41', ?, ?)",
          announcementId(0),
          T,
          T,
        ),
      ).toThrow(/announcement_text_within_10000_bytes/);
      // Times: written by strftime's own form, fractions .001 and .999, NULL where nullable.
      const times = /announcement_times_iso/;
      for (const column of ["starts_at", "ends_at", "published_at", "scheduled_at", "created_at", "updated_at"]) {
        const pair = column === "starts_at" || column === "ends_at";
        const fill = (value: string | null) => (pair ? { starts_at: value, ends_at: value } : { [column]: value });
        for (const value of ["2026-10-12T23:59:59.999Z", "2026-02-28T00:00:00.001Z"]) {
          remove(insert(fill(value)));
        }
        if (column !== "created_at" && column !== "updated_at") {
          remove(insert(fill(null)));
        } else {
          expect(() => insert(fill(null))).toThrow(/NOT NULL/);
        }
        for (const value of [
          "2026-02-30T00:00:00.000Z",
          "2026-10-12T24:00:00.000Z",
          "2026-10-12T24:01:00.000Z",
          "2026-10-12T00:00:00.00Z",
          "2026-10-12T00:00:00.000+00:00",
          "2026-10-12 00:00:00.000Z",
          "not a time at all, 24 b.",
        ]) {
          expect(() => insert(fill(value)), `${column} ${value}`).toThrow(times);
        }
      }
      // An UPDATE is judged too.
      const kept = insert({ starts_at: T, ends_at: T });
      sql.exec("UPDATE announcements SET ends_at = '2026-10-13T00:00:00.000Z', updated_at = ? WHERE id = ?", T, kept);
      expect(() =>
        sql.exec("UPDATE announcements SET updated_at = '2026-10-12T24:00:00.000Z' WHERE id = ?", kept),
      ).toThrow(times);
      // Both ends or neither, the end not before the start.
      const range = /announcement_range/;
      expect(() => insert({ starts_at: T })).toThrow(range);
      expect(() => insert({ ends_at: T })).toThrow(range);
      expect(() => insert({ starts_at: "2026-10-12T00:00:00.001Z", ends_at: T })).toThrow(range);
      // Flags and publication: a published row has a time and no schedule.
      expect(() => insert({ all_day: 2 })).toThrow(/announcement_flags/);
      expect(() => insert({ published: 1 })).toThrow(/announcement_publication/);
      expect(() => insert({ published: 1, published_at: T, scheduled_at: T })).toThrow(/announcement_publication/);
      remove(insert({ published: 1, published_at: T }));
      remove(insert({ scheduled_at: T }));
      // Ids are 18-digit snowflakes and never change; so is the creation time.
      for (const id of ["1", `${announcementId(1)}0`, announcementId(1).replace("2", "x")]) {
        expect(() => insert({ id })).toThrow(/announcement_id_is_a_snowflake/);
      }
      const immutable = /announcements: an announcement's id and creation time never change/;
      expect(() => sql.exec("UPDATE announcements SET id = ? WHERE id = ?", announcementId(999), kept)).toThrow(
        immutable,
      );
      expect(() =>
        sql.exec("UPDATE announcements SET created_at = '2026-10-13T00:00:00.000Z' WHERE id = ?", kept),
      ).toThrow(immutable);
    });
  });

  it("holds 1,000 announcements, 16 of them published or scheduled, on every write that makes one live", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state);
      const insert = inserter(sql);
      const live = /announcements: more than 16 published or scheduled/;
      const published = { published: 1, published_at: T };
      for (let i = 0; i < 8; i++) {
        insert(published);
        insert({ scheduled_at: T });
      }
      expect(() => insert(published)).toThrow(live);
      expect(() => insert({ scheduled_at: T })).toThrow(live);
      const draft = insert();
      expect(() => sql.exec("UPDATE announcements SET published = 1, published_at = ? WHERE id = ?", T, draft)).toThrow(
        live,
      );
      expect(() => sql.exec("UPDATE announcements SET scheduled_at = ? WHERE id = ?", T, draft)).toThrow(live);
      // Publishing a scheduled row makes nothing newly live, so it is not judged.
      const scheduled = sql
        .exec<{ id: string }>("SELECT id FROM announcements WHERE scheduled_at IS NOT NULL LIMIT 1")
        .one().id;
      sql.exec(
        "UPDATE announcements SET published = 1, published_at = scheduled_at, scheduled_at = NULL WHERE id = ?",
        scheduled,
      );
      // Unpublishing one frees a place.
      sql.exec("UPDATE announcements SET published = 0 WHERE id = ?", scheduled);
      sql.exec("UPDATE announcements SET scheduled_at = ? WHERE id = ?", T, draft);
      // 1,000 in all.
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO announcements (id, text, created_at, updated_at)
				SELECT CAST(210000000000000000 + i AS TEXT), 'x', ?2, ?2 FROM n`,
        MAX_ANNOUNCEMENTS - 1 - 17,
        T,
      );
      insert();
      expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM announcements").one().n).toBe(MAX_ANNOUNCEMENTS);
      expect(() => insert()).toThrow(/announcements: more than 1000/);
    });
  });

  it("holds reaction names at their bounds, 8 per announcement, and custom emoji by their shortcode", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state);
      const announcement = inserter(sql)({ published: 1, published_at: T });
      const react = (name: string, account = ALICE, emoji: string | null = null) =>
        sql.exec(
          "INSERT INTO announcement_reactions (announcement_id, account_id, name, custom_emoji_id) VALUES (?, ?, ?, ?)",
          announcement,
          account,
          name,
          emoji,
        );
      const unreact = (name: string) => sql.exec("DELETE FROM announcement_reactions WHERE name = ?", name);
      const check = /announcement_reaction_name_within_128_bytes/;
      // 128 bytes: 32 four-byte characters; 129 refused, NUL, U+0001, DEL, ASCII without a custom emoji.
      for (const name of ["\u{1F600}".repeat(32), "👍", "é"]) {
        react(name);
        unreact(name);
      }
      for (const name of [
        "\u{1F600}".repeat(32) + "x",
        "👍\u0000",
        "\u0000👍",
        "👍\u0001",
        "👍\u007f",
        "a",
        "",
        "blob",
      ]) {
        expect(() => react(name), JSON.stringify(name)).toThrow(check);
      }
      // A custom emoji's reaction is its ASCII shortcode, and the emoji's.
      react("blob", ALICE, EMOJI);
      // (The trigger runs before the CHECK, which backs it up.)
      expect(() => react("blob👍", BOB, EMOJI)).toThrow(/a custom emoji reaction is named by its shortcode/);
      expect(() => react("blab", BOB, EMOJI)).toThrow(/a custom emoji reaction is named by its shortcode/);
      expect(() => react("blob", BOB, "399999999999999999")).toThrow(/shortcode|FOREIGN KEY/);
      // One per (name, account); never changed.
      expect(() => react("blob", ALICE, EMOJI)).toThrow(/UNIQUE constraint failed/);
      expect(() => sql.exec("UPDATE announcement_reactions SET name = '👎'")).toThrow(
        /a reaction is added or removed, never changed/,
      );
      // 8 names: the ninth refused, an existing one still added.
      for (const name of ["1", "2", "3", "4", "5", "6", "7"].map((d) => `${d}⃣`)) {
        react(name);
      }
      expect(() => react("👍")).toThrow(/announcement_reactions: more than 8 names for one announcement/);
      react("1⃣", BOB);
      react("blob", BOB, EMOJI);
      // The rows go with the announcement or the account; dismissals are one per pair.
      sql.exec("INSERT INTO announcement_dismissals (account_id, announcement_id) VALUES (?, ?)", ALICE, announcement);
      expect(() =>
        sql.exec(
          "INSERT INTO announcement_dismissals (account_id, announcement_id) VALUES (?, ?)",
          ALICE,
          announcement,
        ),
      ).toThrow(/UNIQUE|PRIMARY KEY/);
      expect(() =>
        sql.exec(
          "INSERT INTO announcement_dismissals (account_id, announcement_id) VALUES (?, ?)",
          ALICE,
          announcementId(9),
        ),
      ).toThrow(/FOREIGN KEY/);
      sql.exec("DELETE FROM announcements");
      expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM announcement_reactions").one().n).toBe(0);
      expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM announcement_dismissals").one().n).toBe(0);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });
});

describe("0057_trends", () => {
  const NAME = "0057_trends";
  const at = NAMES.indexOf(NAME);
  const T = "2026-10-20T00:00:00.000Z";
  const accountId = (n: number) => String(100_000_000_000_000_000n + BigInt(n));
  const statusId = (n: number) => String(300_000_000_000_000_000n + BigInt(n));

  it("repeats the bounds of stored-bounds.ts in its literals", () => {
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect([MAX_TREND_TAGS, MAX_TREND_STATUSES, TREND_STATUSES_PER_AUTHOR, MAX_TREND_REVIEWS, TREND_SCORE_MAX]).toEqual(
      [250, 250, 3, 10_000, 1e15],
    );
    expect(TREND_ALLOWED_ROWS + TREND_REVIEW_POOL).toBe(MAX_TREND_TAGS);
    expect(sql).toContain(`CONSTRAINT trend_tag_name CHECK (${trendTagNameCheckSql("name")})`);
    expect(sql).toContain(`CONSTRAINT tag_trend_review_name CHECK (${trendTagNameCheckSql("name")})`);
    expect(sql).toContain(`(SELECT count(*) FROM trend_tags) >= ${MAX_TREND_TAGS}\n`);
    expect(sql).toContain(`(SELECT count(*) FROM trend_statuses) >= ${MAX_TREND_STATUSES}\n`);
    expect(sql).toContain(`WHERE account_id = NEW.account_id) >= ${TREND_STATUSES_PER_AUTHOR}\n`);
    for (const table of ["tag_trend_reviews", "status_trend_reviews", "account_trend_reviews"]) {
      expect(sql).toContain(`(SELECT count(*) FROM ${table}) >= ${MAX_TREND_REVIEWS}\n`);
    }
    expect(sql.match(/BETWEEN (?:score|0|0\.3) AND 1e15\b/g)).toHaveLength(3);
    expect(Object.keys(TREND_SETTING_BOUNDS)).toEqual(["trends", "trendable_by_default"]);
    // workerd refuses a LIKE or GLOB pattern over 50 bytes; the name pattern is built from char() and joined.
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
    const built = "'*[' || char(1) || '-/:-^`{-' || char(127) || ']*'";
    expect(sql).toContain(built);
    expect(2 + 1 + "-/:-^`{-".length + 1 + 2).toBe(14);
  });

  async function migrated(state: DurableObjectState, authors = 2) {
    const sql = state.storage.sql;
    await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username) SELECT CAST(100000000000000000 + i AS TEXT),
				'https://kopje.test/ap/users/u' || i, 'u' || i FROM n`,
      authors,
    );
    return sql;
  }

  // `count` public statuses of the author `author` from status number `first`.
  function statuses(sql: SqlStorage, author: number, first: number, count: number) {
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT CAST(?1 AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + ?2 - 1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(300000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, ?3, 'public', ?4 FROM n`,
      first,
      count,
      accountId(author),
      T,
    );
  }

  it("holds tag names, scores and times at their bounds", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state);
      for (const table of ["trend_tags", "tag_trend_reviews"] as const) {
        const insert = (name: SqlStorageValue, values: Record<string, SqlStorageValue> = {}) => {
          const row =
            table === "trend_tags"
              ? { name, score: 1, max_score: 2, max_score_at: T, ...values }
              : { name, trendable: 1, reviewed_at: T, ...values };
          sql.exec(
            `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
              .map(() => "?")
              .join(", ")})`,
            ...Object.values(row),
          );
        };
        const check = table === "trend_tags" ? /trend_tag_name/ : /tag_trend_review_name/;
        // 1,024 bytes (256 four-byte characters) and 256 characters pass; 1,025 bytes, 257 characters fail.
        for (const name of ["\u{1F600}".repeat(256), "é".repeat(256), "a_0", "ß"]) {
          insert(name);
        }
        for (const name of [
          "\u{1F600}".repeat(256) + "a",
          "é".repeat(257),
          "a".repeat(257),
          "",
          "a\u0000",
          "\u0000",
          "a\u0001",
          "A",
          "-",
          "a b",
          "a/b",
          "a:b",
          "a^b",
          "a`b",
          "a{b",
          "a\u007f",
        ]) {
          expect(() => insert(name), JSON.stringify(name)).toThrow(check);
        }
        expect(() => insert(new Uint8Array([0x61]).buffer)).toThrow(check);
        // An imported malformed name: x'C0' and 1,023 continuation bytes, 1,024 bytes and one character.
        sql.exec(
          `INSERT INTO ${table} (name, ${table === "trend_tags" ? "score, max_score, max_score_at" : "trendable, reviewed_at"})
					VALUES (CAST(x'C0' || ?1 AS TEXT), ${table === "trend_tags" ? "1, 1, ?2" : "0, ?2"})`,
          new Uint8Array(1023).fill(0x80).buffer,
          T,
        );
        expect(() =>
          sql.exec(
            `INSERT INTO ${table} (name, ${table === "trend_tags" ? "score, max_score, max_score_at" : "trendable, reviewed_at"})
						VALUES (CAST(x'C080' || ?1 AS TEXT), ${table === "trend_tags" ? "1, 1, ?2" : "0, ?2"})`,
            new Uint8Array(1023).fill(0x80).buffer,
            T,
          ),
        ).toThrow(check);
        const at = table === "trend_tags" ? "max_score_at" : "reviewed_at";
        const times = table === "trend_tags" ? /trend_tag_max_score_at_iso/ : /tag_trend_review_at_iso/;
        for (const [i, value] of ["2026-10-20T23:59:59.999Z", "2026-02-28T00:00:00.001Z"].entries()) {
          insert(`t${i}`, { [at]: value });
        }
        for (const value of [
          "2026-02-30T00:00:00.000Z",
          "2026-10-12T24:00:00.000Z",
          "2026-10-12T24:01:00.000Z",
          "2026-10-12T00:00:00.00Z",
          "2026-10-12T00:00:00.000+00:00",
          "not a time at all, 24 b.",
        ]) {
          expect(() => insert("x", { [at]: value }), value).toThrow(times);
        }
        expect(() => sql.exec(`UPDATE ${table} SET ${at} = '2026-10-12T24:00:00.000Z' WHERE name = 't0'`)).toThrow(
          times,
        );
        sql.exec(`UPDATE ${table} SET ${at} = '2026-10-21T00:00:00.000Z' WHERE name = 't0'`);
      }
      // Scores: 0 <= score <= max_score <= 1e15, numbers only.
      const score = (s: SqlStorageValue, max: SqlStorageValue) =>
        sql.exec("INSERT INTO trend_tags (name, score, max_score, max_score_at) VALUES (?, ?, ?, ?)", "s", s, max, T);
      for (const [s, max] of [
        [-1, 1],
        [null, 1],
        [1, null],
        [1e15 + 1, 1e15 + 1],
        [2, 1],
        [new Uint8Array([0x31]).buffer, 2],
      ] as const) {
        expect(() => score(s, max), JSON.stringify([s instanceof ArrayBuffer ? "blob" : s, max])).toThrow(
          /trend_tag_scores|NOT NULL/,
        );
      }
      score(0, 1e15);
      sql.exec("DELETE FROM trend_tags WHERE name = 's'");
      score(1e15, 1e15);
      // The settings: 'true' and 'false' only, for these two names; other names keep 0049's bounds.
      const setting = /instance_settings: a value past its stored bound/;
      for (const name of ["trends", "trendable_by_default"]) {
        for (const value of ["true", "false"]) {
          sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", name, value);
        }
        for (const value of ["on", "", "TRUE", "true ", "1"]) {
          expect(() =>
            sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", name, value),
          ).toThrow(setting);
          expect(() => sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", value, name)).toThrow(setting);
        }
        expect(() =>
          sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, X'74727565')", name),
        ).toThrow(setting);
        expect(storedSetting(name as "trends", "true")).toBe("true");
        expect(storedSetting(name as "trends", "yes")).toBeNull();
      }
      expect(() =>
        sql.exec("UPDATE instance_settings SET name = 'trends', value = 'x' WHERE name = 'trendable_by_default'"),
      ).toThrow(setting);
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'on')");
    });
  });

  it("caps the trend tables for new keys only, so stored keys update and upsert at the cap", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state, 90);
      // 250 trend tags; the 251st refused; an update and an upsert of a stored key pass.
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO trend_tags (name, score, max_score, max_score_at) SELECT 't' || i, 1, 1, ?2 FROM n`,
        MAX_TREND_TAGS,
        T,
      );
      const tag = (name: string) =>
        sql.exec(
          `INSERT INTO trend_tags (name, score, max_score, max_score_at) VALUES (?, 2, 3, ?)
					ON CONFLICT (name) DO UPDATE SET score = excluded.score, max_score = excluded.max_score`,
          name,
          T,
        );
      expect(() => tag("new")).toThrow(/trend_tags: more than 250/);
      tag("t1");
      sql.exec("UPDATE trend_tags SET score = 5, max_score = 5 WHERE name = 't2'");
      expect(sql.exec("SELECT score FROM trend_tags WHERE name = 't1'").one().score).toBe(2);
      sql.exec("DELETE FROM trend_tags WHERE name = 't3'");
      tag("new");
      // 250 trend statuses of 84 authors at 3 each (the last at 1); the 251st refused, a stored one upserts.
      for (let a = 1; a <= 84; a++) {
        statuses(sql, a, a * 10, a === 84 ? 1 : 3);
      }
      statuses(sql, 85, 2000, 4);
      sql.exec(
        `INSERT INTO trend_statuses (status_id, account_id, score)
				SELECT id, account_id, 1 FROM statuses WHERE account_id <> ?`,
        accountId(85),
      );
      expect(sql.exec("SELECT count(*) AS n FROM trend_statuses").one().n).toBe(250);
      const trend = (id: string, author: string, score = 1) =>
        sql.exec(
          `INSERT INTO trend_statuses (status_id, account_id, score) VALUES (?, ?, ?)
					ON CONFLICT (status_id) DO UPDATE SET score = excluded.score`,
          id,
          author,
          score,
        );
      expect(() => trend(statusId(2000), accountId(85))).toThrow(/trend_statuses: more than 250/);
      trend(statusId(10), accountId(1), 7);
      expect(sql.exec("SELECT score FROM trend_statuses WHERE status_id = ?", statusId(10)).one().score).toBe(7);
      // Three per author: a fourth refused, a stored one still upserted.
      sql.exec("DELETE FROM trend_statuses WHERE account_id IN (?, ?)", accountId(83), accountId(84));
      for (let i = 0; i < 3; i++) {
        trend(statusId(2000 + i), accountId(85));
      }
      expect(() => trend(statusId(2003), accountId(85))).toThrow(/trend_statuses: more than 3 for one author/);
      trend(statusId(2000), accountId(85), 9);
      // The author is the status's, and a row's status and author never change.
      sql.exec("DELETE FROM trend_statuses WHERE account_id = ?", accountId(85));
      expect(() => trend(statusId(2000), accountId(1))).toThrow(/account_id is the status's author/);
      expect(() => trend(statusId(99_999), accountId(1))).toThrow(/account_id is the status's author/);
      trend(statusId(2000), accountId(85));
      expect(() =>
        sql.exec("UPDATE trend_statuses SET account_id = ? WHERE status_id = ?", accountId(1), statusId(2000)),
      ).toThrow(/a row's status and author never change/);
      expect(() =>
        sql.exec("UPDATE trend_statuses SET status_id = ? WHERE status_id = ?", statusId(2001), statusId(2000)),
      ).toThrow(/a row's status and author never change/);
      expect(() => trend(statusId(2001), accountId(85), 0.29)).toThrow(/trend_status_score/);
      expect(() => trend(statusId(2001), accountId(85), 1e15 + 1)).toThrow(/trend_status_score/);
      // Rows go with their status, reviews with theirs.
      sql.exec(
        "INSERT INTO status_trend_reviews (status_id, trendable, reviewed_at) VALUES (?, 1, ?)",
        statusId(2000),
        T,
      );
      sql.exec(
        "INSERT INTO account_trend_reviews (account_id, trendable, reviewed_at) VALUES (?, 0, ?)",
        accountId(85),
        T,
      );
      sql.exec("DELETE FROM statuses WHERE id = ?", statusId(2000));
      expect(sql.exec("SELECT count(*) AS n FROM trend_statuses WHERE status_id = ?", statusId(2000)).one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM status_trend_reviews").one().n).toBe(0);
      sql.exec("DELETE FROM statuses WHERE account_id = ?", accountId(85));
      sql.exec("DELETE FROM accounts WHERE id = ?", accountId(85));
      expect(sql.exec("SELECT count(*) AS n FROM account_trend_reviews").one().n).toBe(0);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  });

  it("caps each review table at 10,000 new keys, and updates a stored decision at the cap", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state, MAX_TREND_REVIEWS + 1);
      statuses(sql, 1, 1, MAX_TREND_REVIEWS + 1);
      const fill = (table: string, key: string, from: string) =>
        sql.exec(
          `INSERT INTO ${table} (${key}, trendable, reviewed_at) SELECT k, 1, ?2 FROM (${from}) LIMIT ?1`,
          MAX_TREND_REVIEWS,
          T,
        );
      fill(
        "tag_trend_reviews",
        "name",
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_TREND_REVIEWS}) SELECT 't' || i AS k FROM n`,
      );
      fill("status_trend_reviews", "status_id", "SELECT id AS k FROM statuses ORDER BY id");
      fill("account_trend_reviews", "account_id", "SELECT id AS k FROM accounts ORDER BY id");
      for (const [table, key, stored, fresh] of [
        ["tag_trend_reviews", "name", "t1", "fresh"],
        ["status_trend_reviews", "status_id", statusId(1), statusId(MAX_TREND_REVIEWS + 1)],
        ["account_trend_reviews", "account_id", accountId(1), accountId(MAX_TREND_REVIEWS + 1)],
      ] as const) {
        const upsert = (value: string) =>
          sql.exec(
            `INSERT INTO ${table} (${key}, trendable, reviewed_at) VALUES (?, 0, ?)
						ON CONFLICT (${key}) DO UPDATE SET trendable = excluded.trendable`,
            value,
            T,
          );
        expect(() => upsert(fresh)).toThrow(new RegExp(`${table}: more than 10000`));
        upsert(stored);
        expect(sql.exec(`SELECT trendable FROM ${table} WHERE ${key} = ?`, stored).one().trendable).toBe(0);
      }
    });
  }, 60_000);

  it("plans each cap trigger as a key seek and a covering count", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = await migrated(state);
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((r) => r.detail);
      expect(plan("SELECT 1 FROM trend_tags WHERE name = 'x'")).toEqual([
        expect.stringMatching(/SEARCH trend_tags USING (?:COVERING INDEX|PRIMARY KEY) .*\(name=\?\)/),
      ]);
      expect(plan("SELECT count(*) FROM trend_statuses WHERE account_id = 'x'").join("\n")).toMatch(
        /SEARCH trend_statuses USING COVERING INDEX trend_statuses_account \(account_id=\?\)/,
      );
      expect(plan("SELECT count(*) FROM tag_trend_reviews").join("\n")).toMatch(/SCAN tag_trend_reviews/);
    });
  });
});

describe("0058_profile_credentials", () => {
  const NAME = "0058_profile_credentials";
  const at = NAMES.indexOf(NAME);

  it("keeps rows as they were, then bounds indexable as stored and the cursor", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a'),
					('100000000000000002', 'https://kopje.test/ap/users/b', 'b')`,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
      );
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(sql.exec("SELECT id, indexable FROM accounts ORDER BY id").toArray()).toEqual([
        { id: "100000000000000001", indexable: null },
        { id: "100000000000000002", indexable: null },
      ]);
      expect(sql.exec("SELECT accept_requests_after FROM local_accounts").toArray()).toEqual([
        { accept_requests_after: null },
      ]);
      const setIndexable = (value: SqlStorageValue) =>
        sql.exec("UPDATE accounts SET indexable = ? WHERE id = '100000000000000002'", value);
      const insert = (value: SqlStorageValue) =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, indexable) VALUES ('100000000000000003', 'https://kopje.test/ap/users/c', 'c', ?)",
          value,
        );
      for (const value of [0, 1, null]) {
        setIndexable(value);
      }
      // INTEGER affinity stores '1' as 1 (and '1' with a NUL after it, read up to the NUL), which is the stored value
      // the trigger judges.
      for (const value of ["1", "1\u0000"]) {
        setIndexable(value);
        expect(
          sql.exec("SELECT typeof(indexable) AS t, indexable FROM accounts WHERE id = '100000000000000002'").one(),
        ).toEqual({ t: "integer", indexable: 1 });
      }
      for (const value of ["yes", 1.5, 2, -1, new Uint8Array([1]).buffer, "\u00001"]) {
        expect(() => setIndexable(value), typeof value === "string" ? JSON.stringify(value) : typeof value).toThrow(
          /indexable past its stored bound/,
        );
        expect(() => insert(value), typeof value === "string" ? JSON.stringify(value) : typeof value).toThrow(
          /indexable past its stored bound/,
        );
      }
      insert(1);
      const setCursor = (value: SqlStorageValue) =>
        sql.exec("UPDATE local_accounts SET accept_requests_after = ?", value);
      for (const value of [0, null, "9007199254740993"]) {
        setCursor(value);
      }
      expect(sql.exec("SELECT CAST(accept_requests_after AS TEXT) AS c FROM local_accounts").one()).toEqual({
        c: "9007199254740993",
      });
      for (const value of [-1, "x", 1.5]) {
        expect(() => setCursor(value), String(value)).toThrow(/accept_requests_after_cursor/);
      }
    });
  });
});

describe("0059_contact_and_activity", () => {
  const NAME = "0059_contact_and_activity";
  const at = NAMES.indexOf(NAME);

  it("holds the 509-byte bound", () => {
    expect(CONTACT_USERNAME_BYTES).toBe(509);
    expect(MIGRATIONS[at]?.sql).toContain("length(CAST(NEW.value AS BLOB)) > 509");
  });

  it("deletes a contact_username row past its bound that a pre-0059 Store holds, and keeps one within it", async () => {
    for (const [value, kept] of [
      [new Uint8Array([97, 108, 105, 99, 101]).buffer, false],
      ["a".repeat(510), false],
      [`${"a".repeat(256)}@remote.test`, false],
      ["a@b@c", false],
      ["alice", true],
    ] as const) {
      const store = freshStore();
      await runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        sql.exec(
          "INSERT INTO instance_settings (name, value) VALUES ('contact_username', ?), ('title', 'Herd')",
          value,
        );
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
        expect(sql.exec("SELECT name FROM instance_settings ORDER BY name").toArray()).toEqual([
          ...(kept ? [{ name: "contact_username" }] : []),
          { name: "title" },
        ]);
        // The instance reads without throwing and names no contact (alice has no account here), at the current schema.
        await upgradeAll(kernel(state, MIGRATIONS));
        const info = instanceInfo.run(sql, { now: NOW, storeNow: NOW, present: { origin: "https://kopje.test" } });
        expect(info).toMatchObject({ title: "Herd", contactAccount: null, contactUsername: kept ? "alice" : null });
      });
    }
  });

  it("keeps rows as they were, then bounds active_on and contact_username as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a')",
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
      );
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('title', 'Herd')");
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(sql.exec("SELECT account_id, email, active_on FROM local_accounts").toArray()).toEqual([
        { account_id: "100000000000000001", email: "a@example.com", active_on: null },
      ]);
      expect(sql.exec("SELECT name, value FROM instance_settings").toArray()).toEqual([
        { name: "title", value: "Herd" },
      ]);
      const setDay = (value: SqlStorageValue) => sql.exec("UPDATE local_accounts SET active_on = ?", value);
      for (const value of [null, "2026-10-21", "0001-01-01", "9999-12-31"]) {
        setDay(value);
      }
      for (const value of [
        20261021,
        new Uint8Array([50]).buffer,
        "2026-13-01",
        "2026-02-30",
        "2026-10-211",
        "2026-10-2",
        "2026-10-2\u0000",
        "2026-1-021",
      ]) {
        expect(() => setDay(value), typeof value === "string" ? JSON.stringify(value) : typeof value).toThrow(
          /active_on_date/,
        );
      }
      const insert = (value: SqlStorageValue, name = "contact_username") =>
        sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", name, value);
      const update = (value: SqlStorageValue) =>
        sql.exec("UPDATE instance_settings SET value = ? WHERE name = 'contact_username'", value);
      insert("alice");
      update("bob@remote.test");
      for (const value of [
        "",
        "a@b@c",
        "@a",
        "a@",
        "a b",
        "a\u0000",
        `${"a".repeat(256)}@remote.test`,
        `a@${"d".repeat(508)}`,
        new Uint8Array([97]).buffer,
      ]) {
        const shown = typeof value === "string" ? JSON.stringify(value.slice(0, 20)) : typeof value;
        expect(() => insert(value), shown).toThrow(/instance_settings: a value past its stored bound/);
        expect(() => update(value), shown).toThrow(/instance_settings: a value past its stored bound/);
      }
      // TEXT affinity stores an integer as its text, which is a username.
      insert(7);
      expect(sql.exec("SELECT typeof(value) AS t FROM instance_settings WHERE name = 'contact_username'").one().t).toBe(
        "text",
      );
      update("bob@remote.test");
      // Other names are left alone; renaming one of their rows to contact_username is judged too.
      insert("a b", "some_other_name");
      sql.exec("DELETE FROM instance_settings WHERE name = 'contact_username'");
      expect(() =>
        sql.exec("UPDATE instance_settings SET name = 'contact_username' WHERE name = 'some_other_name'"),
      ).toThrow(/a value past its stored bound/);
      sql.exec("UPDATE instance_settings SET name = 'contact_username' WHERE name = 'title'");
      expect(sql.exec("SELECT value FROM instance_settings WHERE name = 'contact_username'").one().value).toBe("Herd");
    });
  });
});

describe("0060_account_moves", () => {
  const NAME = "0060_account_moves";
  const at = NAMES.indexOf(NAME);
  const A = "100000000000000001";
  const B = "100000000000000002";
  const LOCAL = "100000000000000003";

  it("keeps rows as they were with no pointer, then bounds the pointer as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.test/users/a', 'a', 'remote.test'),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test'), (?3, 'https://kopje.test/ap/users/c', 'c', NULL)`,
        A,
        B,
        LOCAL,
      );
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(sql.exec("SELECT id, domain, moved_to_account_id FROM accounts ORDER BY id").toArray()).toEqual([
        { id: A, domain: "remote.test", moved_to_account_id: null },
        { id: B, domain: "remote.test", moved_to_account_id: null },
        { id: LOCAL, domain: null, moved_to_account_id: null },
      ]);
      const update = (value: SqlStorageValue, id = A) =>
        sql.exec("UPDATE accounts SET moved_to_account_id = ? WHERE id = ?", value, id);
      const insert = (value: SqlStorageValue, domain: string | null = "remote.test") =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, moved_to_account_id) VALUES ('100000000000000004', 'https://remote.test/users/d', 'd', ?, ?)",
          domain,
          value,
        );
      // Another account's id, a local one's too, a dangling one and none.
      for (const value of [B, LOCAL, "999999999999999999", null]) {
        update(value);
      }
      // In order: the storage class (TEXT affinity stores an integer as its text, so a BLOB), 17 and 19 bytes, a NUL
      // at 18 bytes, a non-digit, the row's own id, a local row.
      const refused: [string, SqlStorageValue, string?][] = [
        ["a BLOB", new Uint8Array([...B].map((c) => c.charCodeAt(0))).buffer],
        ["17 bytes", B.slice(1)],
        ["19 bytes", `${B}0`],
        ["a NUL", `${B.slice(0, 17)}\u0000`],
        ["a non-digit", `${B.slice(0, 17)}x`],
        ["its own id", A],
        ["on a local row", B, LOCAL],
      ];
      for (const [name, value, id] of refused) {
        expect(() => update(value, id), name).toThrow(/accounts: moved_to_account_id past its stored bound/);
      }
      for (const [name, value] of refused.slice(0, 5)) {
        expect(() => insert(value), name).toThrow(/accounts: moved_to_account_id past its stored bound/);
      }
      expect(() => insert(B, null)).toThrow(/accounts: moved_to_account_id past its stored bound/);
      insert(B);
      // The row's domain is watched too: a pointing row never becomes a local one.
      expect(() => sql.exec("UPDATE accounts SET domain = NULL WHERE id = '100000000000000004'")).toThrow(
        /accounts: moved_to_account_id past its stored bound/,
      );
      expect(sql.exec("SELECT count(*) AS n FROM accounts WHERE moved_to_account_id IS NOT NULL").one().n).toBe(1);
      expect(
        sql.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'accounts_moved_to'").toArray(),
      ).toEqual([{ name: "accounts_moved_to" }]);
    });
  });
});

describe("0061_account_static_images", () => {
  const NAME = "0061_account_static_images";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REMOTE = "100000000000000002";
  const IMAGE = "https://kopje.test/media/AAAA/full.webp";
  const STILL = "https://kopje.test/media/AAAA/small.webp";
  const REFUSED = /accounts: static image past its stored bound/;

  it("keeps rows as they were with no static, then bounds both statics as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, avatar_url, header_url) VALUES
					(?1, 'https://kopje.test/ap/users/a', 'a', NULL, ?3, ?3),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test', 'https://remote.test/b.png', NULL)`,
        LOCAL,
        REMOTE,
        IMAGE,
      );
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(
        sql.exec("SELECT id, avatar_url, avatar_static_url, header_static_url FROM accounts ORDER BY id").toArray(),
      ).toEqual([
        { id: LOCAL, avatar_url: IMAGE, avatar_static_url: null, header_static_url: null },
        { id: REMOTE, avatar_url: "https://remote.test/b.png", avatar_static_url: null, header_static_url: null },
      ]);
      // The bytes of `text`, each code unit below 256 one byte: 0xFF is no UTF-8 lead byte, so a value of them is
      // malformed UTF-8 that length() counts as fewer characters than its bytes.
      const blob = (text: string) => new Uint8Array([...text].map((c) => c.charCodeAt(0))).buffer;
      const malformed = (bytes: number) => blob(`https://x/${"\u00ff".repeat(bytes - 10)}`);
      // In order: the storage class (TEXT affinity stores a number as its text, so a BLOB), 513 ASCII bytes, 513 bytes
      // of malformed UTF-8, a NUL. A malformed value is bound as TEXT cast from its bytes.
      const values: [string, SqlStorageValue, string?][] = [
        ["a BLOB", blob(STILL)],
        ["513 bytes", `https://x/${"a".repeat(503)}`],
        ["513 malformed bytes", malformed(513), "CAST(? AS TEXT)"],
        ["a NUL", `${STILL}\u0000`],
      ];
      for (const column of ["avatar_static_url", "header_static_url"]) {
        const update = (value: SqlStorageValue, id = LOCAL, expression = "?") =>
          sql.exec(`UPDATE accounts SET ${column} = ${expression} WHERE id = ?`, value, id);
        for (const [name, value, expression] of values) {
          expect(() => update(value, LOCAL, expression), `${column}: ${name}`).toThrow(REFUSED);
        }
        expect(() => update(STILL, REMOTE), `${column} on a remote row`).toThrow(REFUSED);
        // 512 bytes, of malformed UTF-8 too, and NULL are accepted.
        update(`https://x/${"a".repeat(502)}`);
        update(malformed(512), LOCAL, "CAST(? AS TEXT)");
        expect(sql.exec(`SELECT length(CAST(${column} AS BLOB)) AS n FROM accounts WHERE id = ?`, LOCAL).one().n).toBe(
          512,
        );
        update(null);
        update(STILL);
      }
      // The structure: never without its image, so the image is not cleared under a static, and a row holding one never
      // becomes a remote one.
      expect(() => sql.exec("UPDATE accounts SET avatar_url = NULL WHERE id = ?", LOCAL)).toThrow(REFUSED);
      expect(() => sql.exec("UPDATE accounts SET header_url = NULL WHERE id = ?", LOCAL)).toThrow(REFUSED);
      expect(() => sql.exec("UPDATE accounts SET domain = 'remote.test' WHERE id = ?", LOCAL)).toThrow(REFUSED);
      sql.exec("UPDATE accounts SET avatar_url = NULL, avatar_static_url = NULL WHERE id = ?", LOCAL);
      const insert = (domain: string | null, avatar: string | null, still: SqlStorageValue) =>
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain, avatar_url, avatar_static_url)
					VALUES ('100000000000000003', 'https://kopje.test/ap/users/c', 'c', ?, ?, ?)`,
          domain,
          avatar,
          still,
        );
      for (const [name, value, expression] of values) {
        if (expression === undefined) {
          expect(() => insert(null, IMAGE, value), `insert: ${name}`).toThrow(REFUSED);
        }
      }
      expect(() => insert("remote.test", IMAGE, STILL)).toThrow(REFUSED);
      expect(() => insert(null, null, STILL)).toThrow(REFUSED);
      insert(null, IMAGE, STILL);
      expect(sql.exec("SELECT count(*) AS n FROM accounts WHERE avatar_static_url IS NOT NULL").one().n).toBe(1);
    });
  });
});

// The accounts of the account warning migrations' tests: WARNED_LOCAL, a local account, and WARNED_REMOTE.
const WARNED_LOCAL = "100000000000000001";
const WARNED_REMOTE = "100000000000000002";

function seedWarnedAccounts(sql: SqlStorage): void {
  sql.exec(
    `INSERT INTO accounts (id, uri, username, domain) VALUES
			(?1, 'https://kopje.test/ap/users/a', 'a', NULL), (?2, 'https://remote.test/users/b', 'b', 'remote.test')`,
    WARNED_LOCAL,
    WARNED_REMOTE,
  );
  sql.exec(
    "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
    WARNED_LOCAL,
  );
}

describe("0062_account_warnings", () => {
  const NAME = "0062_account_warnings";
  const at = NAMES.indexOf(NAME);
  const LOCAL = WARNED_LOCAL;
  const REMOTE = WARNED_REMOTE;
  const ID = "300000000000000001";
  const STAMP = "2026-10-12T00:00:00.000Z";

  // The accounts, and a notification of the local one, before the file.
  const seed = (sql: SqlStorage) => {
    seedWarnedAccounts(sql);
    sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", LOCAL, REMOTE);
  };

  // The bytes of `text`, each code unit below 256 one byte.
  const blob = (text: string) => new Uint8Array([...text].map((c) => c.charCodeAt(0))).buffer;

  it("keeps notifications as they were, then bounds each column as stored, in order, on INSERT and UPDATE", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seed(sql);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT type, account_warning_id FROM notifications").toArray()).toEqual([
        { type: "follow", account_warning_id: null },
      ]);
      // A row within the bounds, then `column` updated to the value; or a row inserted with it.
      const update = (column: string, value: SqlStorageValue, expression = "?") => {
        sql.exec("DELETE FROM account_warnings");
        sql.exec(
          "INSERT INTO account_warnings (id, target_account_id, action, created_at) VALUES (7, ?, 'none', ?)",
          LOCAL,
          STAMP,
        );
        sql.exec(`UPDATE account_warnings SET ${column} = ${expression} WHERE id = 7`, value);
      };
      const insert = (column: string, value: SqlStorageValue, expression = "?") => {
        sql.exec("DELETE FROM account_warnings");
        const columns = { target_account_id: `'${LOCAL}'`, action: "'none'", text: "''", created_at: `'${STAMP}'` };
        const names = [...Object.keys(columns).filter((name) => name !== column), column];
        const values = [...Object.entries(columns).flatMap(([name, v]) => (name === column ? [] : [v])), expression];
        sql.exec(`INSERT INTO account_warnings (${names.join(", ")}) VALUES (${values.join(", ")})`, value);
      };
      const ids = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => String(BigInt(ID) + BigInt(i))));
      const malformed = (bytes: number) => blob("ÿ".repeat(bytes));
      // In order: the storage class, the raw bytes (malformed UTF-8 counted as bytes), NUL; then the structure.
      const refused: [string, string, SqlStorageValue, RegExp, string?][] = [
        ["action", "another action", "suspend", /account_warning_action/],
        ["text", "a BLOB", blob("stop"), /account_warning_text_within_10000_bytes/],
        ["text", "10,001 bytes", "a".repeat(WARNING_TEXT_BYTES + 1), /account_warning_text_within_10000_bytes/],
        [
          "text",
          "10,001 malformed bytes",
          malformed(WARNING_TEXT_BYTES + 1),
          /account_warning_text_within_10000_bytes/,
          "CAST(? AS TEXT)",
        ],
        ["text", "a NUL", "a\u0000b", /account_warning_text_within_10000_bytes/],
        ["created_at", "hour 24", "2026-10-12T24:00:00.000Z", /account_warning_created_at_iso/],
        ["created_at", "another form", "2026-10-12 00:00:00", /account_warning_created_at_iso/],
        ["status_ids", "a BLOB", blob("[]"), /status_ids past its stored bound/],
        [
          "status_ids",
          `${WARNING_STATUS_IDS_BYTES + 1} bytes`,
          `[${" ".repeat(WARNING_STATUS_IDS_BYTES - 1)}]`,
          /status_ids past its stored bound/,
        ],
        ["status_ids", "[] and a NUL", "[]\u0000", /status_ids past its stored bound/],
        ["status_ids", "[] and trailing bytes", "[] x", /status_ids past its stored bound/],
        ["status_ids", "malformed JSON", '["1"', /status_ids past its stored bound/],
        ["status_ids", "an object", "{}", /status_ids past its stored bound/],
        ["status_ids", "a number", 5, /status_ids past its stored bound/],
        [
          "status_ids",
          `${WARNING_STATUS_IDS + 1} ids`,
          ids(WARNING_STATUS_IDS + 1).replaceAll('"', ""),
          /status_ids past its stored bound/,
        ],
        [
          "status_ids",
          `${WARNING_STATUS_IDS + 1} ids as text`,
          ids(WARNING_STATUS_IDS + 1),
          /status_ids past its stored bound/,
        ],
        ["status_ids", "a number element", `[${ID}]`, /status_ids past its stored bound/],
        ["status_ids", "a short id", '["1"]', /status_ids past its stored bound/],
        ["status_ids", "a non-digit", `["${ID.slice(0, -1)}x"]`, /status_ids past its stored bound/],
        // An escaped NUL decodes to 18 bytes that GLOB stops at: judged on the decoded bytes.
        ["status_ids", "an escaped NUL", '["30000000000000000\\u0000"]', /status_ids past its stored bound/],
        ["status_ids", "a nested array", `[["${ID}"]]`, /status_ids past its stored bound/],
      ];
      for (const [column, name, value, error, expression] of refused) {
        expect(() => update(column, value, expression), `UPDATE ${column}: ${name}`).toThrow(error);
        expect(() => insert(column, value, expression), `INSERT ${column}: ${name}`).toThrow(error);
      }
      // The bounds themselves, of malformed UTF-8 too, are accepted.
      for (const [column, value, expression] of [
        ["text", "é".repeat(WARNING_TEXT_BYTES / 2)],
        ["text", malformed(WARNING_TEXT_BYTES), "CAST(? AS TEXT)"],
        ["status_ids", ids(WARNING_STATUS_IDS)],
        ["status_ids", "[]"],
        ["status_ids", null],
      ] as [string, SqlStorageValue, string?][]) {
        update(column, value, expression);
        insert(column, value, expression);
      }
      expect(JSON.stringify(JSON.parse(ids(WARNING_STATUS_IDS))).length).toBe(WARNING_STATUS_IDS_BYTES);
      // The target is a local account.
      expect(() =>
        sql.exec(
          "INSERT INTO account_warnings (target_account_id, action, created_at) VALUES (?, 'none', ?)",
          REMOTE,
          STAMP,
        ),
      ).toThrow(/FOREIGN KEY constraint failed/);
    });
  });

  // The writer's twin (storedWarningStatusIds, which judges a report's stored status_ids before a warning copies them)
  // accepts exactly what the triggers accept, and what it writes back is accepted.
  it("agrees with storedWarningStatusIds on what status_ids may be stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      const full = JSON.stringify(Array.from({ length: WARNING_STATUS_IDS }, (_, i) => String(BigInt(ID) + BigInt(i))));
      const candidates = [
        "[]",
        ` [ "${ID}" ] `,
        `["${ID}"]`,
        full,
        `[${full.slice(1, -1)},"${ID}"]`,
        `["\\u0033${ID.slice(1)}"]`,
        `[${ID}]`,
        '["1"]',
        `["${ID}", null]`,
        `["${ID}"`,
        "{}",
        '"x"',
        "[] x",
        "[]\u0000",
        '["30000000000000000\\u0000"]',
        `[${" ".repeat(WARNING_STATUS_IDS_BYTES)}]`,
      ];
      for (const raw of candidates) {
        const stored = storedWarningStatusIds(raw);
        let accepted = true;
        try {
          sql.exec(
            "INSERT INTO account_warnings (target_account_id, action, status_ids, created_at) VALUES (?, 'none', ?, ?)",
            LOCAL,
            raw,
            STAMP,
          );
        } catch {
          accepted = false;
        }
        expect(stored !== null, raw.slice(0, 40)).toBe(accepted);
        if (stored !== null) {
          sql.exec(
            "INSERT INTO account_warnings (target_account_id, action, status_ids, created_at) VALUES (?, 'none', ?, ?)",
            LOCAL,
            stored,
            STAMP,
          );
          expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(WARNING_STATUS_IDS_BYTES);
        }
      }
      expect(storedWarningStatusIds(null)).toBeNull();
    });
  });

  it("cascades from the local account to its warnings and from a warning to its notification, through indexes", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      expect(
        sql
          .exec('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?)', "account_warnings")
          .toArray(),
      ).toEqual([{ table: "local_accounts", from: "target_account_id", to: "account_id", on_delete: "CASCADE" }]);
      expect(
        sql
          .exec(
            `SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?) WHERE "from" = 'account_warning_id'`,
            "notifications",
          )
          .toArray(),
      ).toEqual([{ table: "account_warnings", from: "account_warning_id", to: "id", on_delete: "CASCADE" }]);
      const warning = () =>
        sql
          .exec<{ id: number }>(
            "INSERT INTO account_warnings (target_account_id, action, created_at) VALUES (?, 'none', ?) RETURNING id",
            LOCAL,
            STAMP,
          )
          .one().id;
      // Before 0063 the natural key holds one per sender, so `from` varies the sender.
      const notified = (id: number, from = LOCAL) =>
        sql.exec(
          "INSERT INTO notifications (account_id, type, from_account_id, account_warning_id) VALUES (?, 'moderation_warning', ?, ?)",
          LOCAL,
          from,
          id,
        );
      const [first, second] = [warning(), warning()];
      notified(first);
      expect(() => notified(first, REMOTE)).toThrow(/UNIQUE constraint failed: notifications.account_warning_id/);
      expect(() => notified(99, REMOTE)).toThrow(/FOREIGN KEY constraint failed/);
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail)
          .join("\n");
      expect(plan("SELECT id FROM notifications WHERE account_warning_id = 7")).toContain(
        "notifications_account_warning",
      );
      expect(plan(`SELECT id FROM account_warnings WHERE target_account_id = '${LOCAL}'`)).toContain(
        "account_warnings_target",
      );
      sql.exec("DELETE FROM account_warnings WHERE id = ?", first);
      expect(sql.exec("SELECT count(*) AS n FROM notifications WHERE type = 'moderation_warning'").one().n).toBe(0);
      notified(second);
      sql.exec("DELETE FROM local_accounts WHERE account_id = ?", LOCAL);
      expect(sql.exec("SELECT count(*) AS n FROM account_warnings").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM notifications WHERE type = 'moderation_warning'").one().n).toBe(0);
    });
  });
});

describe("0063_account_warning_notifications_key", () => {
  const NAME = "0063_account_warning_notifications_key";
  const at = NAMES.indexOf(NAME);
  const LOCAL = WARNED_LOCAL;
  const REMOTE = WARNED_REMOTE;

  it("keys a moderation_warning by its warning, and every other notification as before", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seedWarnedAccounts(sql);
      for (let i = 0; i < 2; i++) {
        sql.exec(
          "INSERT INTO account_warnings (target_account_id, action, created_at) VALUES (?, 'none', '2026-10-12T00:00:00.000Z')",
          LOCAL,
        );
      }
      const warned = (id: number) =>
        sql.exec(
          "INSERT INTO notifications (account_id, type, from_account_id, account_warning_id) VALUES (?1, 'moderation_warning', ?1, ?2)",
          LOCAL,
          id,
        );
      warned(1);
      // Before the file, a second warning of the account collides on the natural key.
      expect(() => warned(2)).toThrow(/UNIQUE constraint failed: index 'notifications_natural'/);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      warned(2);
      expect(() => warned(2)).toThrow(/UNIQUE constraint failed/);
      const follow = "INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)";
      sql.exec(follow, LOCAL, REMOTE);
      expect(() => sql.exec(follow, LOCAL, REMOTE)).toThrow(/UNIQUE constraint failed: index 'notifications_natural'/);
      const plan = sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE account_id = '1' AND type = 'mention'
					AND from_account_id = '2' AND IFNULL(status_id, '') = '3'`,
        )
        .toArray()
        .map((row) => row.detail);
      expect(plan.join("\n")).toContain("notifications_natural");
    });
  });
});

describe("0064_status_applications", () => {
  const NAME = "0064_status_applications";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REMOTE = "100000000000000002";
  const OWN = "100000000000000011";
  const BOOST = "100000000000000012";
  const THEIRS = "100000000000000013";
  // A Kopje client id (43 base64url characters) and a converted legacy client's (a UUID).
  const CLIENT = "A".repeat(42) + "_";
  const LEGACY = "0b8c4a2e-6f1d-4e3a-9c7b-5d2e8f1a3b4c";
  const REFUSED = /statuses: application_id past its stored bound/;

  it("keeps rows as they were with no app, then bounds the app as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test')`,
        LOCAL,
        REMOTE,
      );
      const status = (id: string, account: string, reblogOf: string | null = null) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, ?3, 'public', '', '2026-10-22T00:00:00.000Z')`,
          id,
          account,
          reblogOf,
        );
      status(OWN, LOCAL);
      status(BOOST, LOCAL, OWN);
      status(THEIRS, REMOTE);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT id, application_id FROM statuses ORDER BY id").toArray()).toEqual([
        { id: OWN, application_id: null },
        { id: BOOST, application_id: null },
        { id: THEIRS, application_id: null },
      ]);
      const update = (value: SqlStorageValue, id = OWN) =>
        sql.exec("UPDATE statuses SET application_id = ? WHERE id = ?", value, id);
      // In order: the storage class (TEXT affinity stores a number as its text, so a BLOB), 65 bytes, a NUL, a
      // character outside base64url, the row (a boost, a remote author), and the empty string.
      const refused: [string, SqlStorageValue, string?][] = [
        ["a BLOB", blob(CLIENT)],
        ["65 bytes", "a".repeat(APP_ID_BYTES + 1)],
        ["a NUL", `${CLIENT}\u0000`],
        ["a '*'", `${CLIENT.slice(1)}*`],
        ["on a boost", CLIENT, BOOST],
        ["by a remote author", CLIENT, THEIRS],
        ["empty", ""],
        ["a space", `${CLIENT.slice(1)} `],
        ["a non-ASCII letter", `${CLIENT.slice(1)}\u00e9`],
      ];
      for (const [name, value, id] of refused) {
        expect(() => update(value, id), name).toThrow(REFUSED);
      }
      for (const accepted of [CLIENT, LEGACY, "a".repeat(APP_ID_BYTES), "-", null]) {
        update(accepted);
        expect(sql.exec("SELECT application_id FROM statuses WHERE id = ?", OWN).one().application_id).toBe(accepted);
      }
      // The watched columns: a status holding an app never becomes a boost or a remote author's, and a deferred boost
      // link of a row without one passes.
      update(CLIENT);
      expect(() => sql.exec("UPDATE statuses SET reblog_of_id = ? WHERE id = ?", THEIRS, OWN)).toThrow(REFUSED);
      expect(() => sql.exec("UPDATE statuses SET account_id = ? WHERE id = ?", REMOTE, OWN)).toThrow(REFUSED);
      sql.exec("UPDATE statuses SET reblog_of_id = NULL WHERE id = ?", BOOST);
      sql.exec("UPDATE statuses SET reblog_of_id = ? WHERE id = ?", OWN, BOOST);
      const insert = (id: string, account: string, value: SqlStorageValue, reblogOf: string | null = null) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at, application_id)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, ?3, 'public', '', '2026-10-22T00:00:00.000Z', ?4)`,
          id,
          account,
          reblogOf,
          value,
        );
      expect(() => insert("100000000000000014", LOCAL, blob(CLIENT))).toThrow(REFUSED);
      expect(() => insert("100000000000000014", LOCAL, CLIENT, OWN)).toThrow(REFUSED);
      expect(() => insert("100000000000000014", REMOTE, CLIENT)).toThrow(REFUSED);
      insert("100000000000000014", LOCAL, LEGACY);
      expect(sql.exec("SELECT count(*) AS n FROM statuses WHERE application_id IS NOT NULL").one().n).toBe(2);
    });
  });

  it("accepts exactly what storedApplicationId keeps", () => {
    for (const value of [CLIENT, LEGACY, "a".repeat(APP_ID_BYTES), "-", "_"]) {
      expect(storedApplicationId(value)).toBe(value);
    }
    for (const value of ["", "a".repeat(APP_ID_BYTES + 1), `${CLIENT}\u0000`, `${CLIENT}*`, "é", 42, null, undefined]) {
      expect(storedApplicationId(value)).toBeNull();
    }
  });
});

describe("0065_media_blurhash", () => {
  const NAME = "0065_media_blurhash";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REMOTE = "100000000000000002";
  const STATUS = "100000000000000011";
  const OWN_MEDIA = "100000000000000021";
  const THEIR_MEDIA = "100000000000000022";
  const REFUSED = /media_attachments: blurhash past its stored bound/;

  it("keeps media as they were with no blurhash, then bounds the blurhash as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test')`,
        LOCAL,
        REMOTE,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?1, 'https://remote.test/o/1', ?2, 'public', '', '2026-10-22T00:00:00.000Z')`,
        STATUS,
        REMOTE,
      );
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, status_id, type, url) VALUES
					(?1, ?2, NULL, 'image', 'https://kopje.test/files/a'), (?3, ?4, ?5, 'image', 'https://remote.test/m/1')`,
        OWN_MEDIA,
        LOCAL,
        THEIR_MEDIA,
        REMOTE,
        STATUS,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT id, blurhash FROM media_attachments ORDER BY id").toArray()).toEqual([
        { id: OWN_MEDIA, blurhash: null },
        { id: THEIR_MEDIA, blurhash: null },
      ]);
      const update = (value: SqlStorageValue, id = THEIR_MEDIA) =>
        sql.exec("UPDATE media_attachments SET blurhash = ? WHERE id = ?", value, id);
      const valid = blurhashOf(4, 3);
      // In order: the storage class, the bytes, a NUL, a character outside base83, the size flag, the length.
      const refused: [string, SqlStorageValue][] = [
        ["a BLOB", blob(valid)],
        ["5 bytes", "LEHV6"],
        ["55 bytes", `${blurhashOf(5, 5)}0`],
        ["a NUL", `${valid.slice(0, -1)}\u0000`],
        ["a NUL past a valid value", `${blurhashOf(1, 1)}\u0000`],
        ["a space", `${valid.slice(0, -1)} `],
        ["a '\"'", `${valid.slice(0, -1)}"`],
        ["a '\\'", `${valid.slice(0, -1)}\\`],
        ["a '<'", `${valid.slice(0, -1)}<`],
        ["a non-ASCII letter", `${valid.slice(0, -2)}\u00e9`],
        ["a valid first line, then more", `U${"0".repeat(34)}\n`],
        ["x of 6", blurhashOf(6, 1)],
        ["y of 6", blurhashOf(1, 6)],
        ["x of 9 and y of 9", blurhashOf(9, 9).slice(0, BLURHASH_BYTES)],
        ["one character short", valid.slice(0, -1)],
        ["one character long", `${valid}0`],
        ["empty", ""],
      ];
      for (const [name, value] of refused) {
        expect(() => update(value), name).toThrow(REFUSED);
      }
      for (const accepted of [blurhashOf(1, 1), blurhashOf(5, 5, "~"), valid, null]) {
        for (const id of [OWN_MEDIA, THEIR_MEDIA]) {
          update(accepted, id);
          expect(sql.exec("SELECT blurhash FROM media_attachments WHERE id = ?", id).one().blurhash).toBe(accepted);
        }
      }
      const insert = (id: string, value: SqlStorageValue) =>
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, type, url, blurhash)
					VALUES (?1, ?2, 'image', 'https://kopje.test/files/b', ?3)`,
          id,
          LOCAL,
          value,
        );
      expect(() => insert("100000000000000023", blob(valid))).toThrow(REFUSED);
      expect(() => insert("100000000000000023", blurhashOf(6, 1))).toThrow(REFUSED);
      insert("100000000000000023", blurhashOf(5, 5));
      expect(sql.exec("SELECT count(*) AS n FROM media_attachments WHERE blurhash IS NOT NULL").one().n).toBe(1);
    });
  });
});

describe("0066_field_verification", () => {
  const NAME = "0066_field_verification";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REFUSED = /local_accounts: verified_links past its stored bound/;
  const TIME = "2026-10-22T00:00:00.000Z";

  it("keeps local accounts as they were with nothing due, then bounds the new columns as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL)",
        LOCAL,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, fields)
				VALUES (?1, 'a@example.com', X'00', X'00', 'k', '[{"name":"n","value":"https://a.example/"}]')`,
        LOCAL,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql
          .exec(
            `SELECT links_due_at, links_hold_until, links_claim, links_attempts, verified_links, fields
						FROM local_accounts`,
          )
          .toArray(),
      ).toEqual([
        {
          links_due_at: null,
          links_hold_until: null,
          links_claim: 0,
          links_attempts: 0,
          verified_links: null,
          fields: '[{"name":"n","value":"https://a.example/"}]',
        },
      ]);
      const set = (column: string, value: SqlStorageValue) =>
        sql.exec(`UPDATE local_accounts SET ${column} = ? WHERE account_id = ?`, value, LOCAL);
      for (const [column, check, refused] of [
        // A numeric text is stored as its integer (INTEGER affinity), so only another text is refused.
        ["links_due_at", "links_due_at_time", [-1, 1.5, "5x", blob("5")]],
        ["links_hold_until", "links_hold_until_time", [-1, 1.5, "x"]],
        ["links_claim", "links_claim_count", [-1, null, "x", 2.5]],
        ["links_attempts", "links_attempts_count", [-1, 3, null, "one"]],
      ] as const) {
        for (const value of refused) {
          expect(
            () => set(column, value),
            `${column} ${value instanceof ArrayBuffer ? "BLOB" : JSON.stringify(value)}`,
          ).toThrow(value === null ? /NOT NULL/ : new RegExp(check));
        }
      }
      set("links_due_at", Number.MAX_SAFE_INTEGER);
      set("links_attempts", 2);
      const pair = (value: string, time = TIME) => [value, time];
      const max = (c: string) => `https://${c.repeat(255 - "https://".length)}`;
      // In order: the storage class, the bytes, NUL, the structure, the values, the times, the values once each.
      const refused: [string, SqlStorageValue][] = [
        ["a BLOB", blob(JSON.stringify([pair("https://a/")]))],
        ["an integer", 7],
        [
          `${VERIFIED_LINKS_BYTES + 1} bytes`,
          `${JSON.stringify([pair("https://a/")])}${" ".repeat(VERIFIED_LINKS_BYTES)}`,
        ],
        ["a raw NUL after a valid value", `${JSON.stringify([pair("https://a/")])}\u0000junk`],
        ["not JSON", '[["https://a/",'],
        ["an object", JSON.stringify({ a: pair("https://a/") })],
        ["an empty array", "[]"],
        ["five elements", JSON.stringify(Array.from({ length: 5 }, (_, i) => pair(`https://a${i}/`)))],
        ["a non-array element", JSON.stringify(["https://a/"])],
        ["a triple", JSON.stringify([["https://a/", TIME, "x"]])],
        ["a number value", JSON.stringify([[1, TIME]])],
        ["a number time", JSON.stringify([["https://a/", 1]])],
        ["an empty value", JSON.stringify([pair("")])],
        ["a 256-byte value", JSON.stringify([pair(`${max("a")}a`)])],
        ["a decoded NUL", '[["https://a/\\u0000b","2026-10-22T00:00:00.000Z"]]'],
        ["an escaped non-ASCII value", '[["https://a/\\u00e9","2026-10-22T00:00:00.000Z"]]'],
        ["a non-ASCII value", JSON.stringify([pair("https://\u00e9/")])],
        ["a space", JSON.stringify([pair("https://a/ b")])],
        ["an invalid time", JSON.stringify([pair("https://a/", "2026-99-99T99:99:99.999Z")])],
        ["a time with no milliseconds", JSON.stringify([pair("https://a/", "2026-10-22T00:00:00Z")])],
        ["hour 24", JSON.stringify([pair("https://a/", "2026-10-22T24:00:00.000Z")])],
        ["a duplicate value", JSON.stringify([pair("https://a/"), pair("https://a/", "2026-10-23T00:00:00.000Z")])],
      ];
      for (const [name, value] of refused) {
        expect(() => set("verified_links", value), name).toThrow(REFUSED);
      }
      // The widest values escape every character but the scheme's to two bytes: four of them stay within the derived
      // worst (every character escaped), well within the bound.
      const widest = JSON.stringify(Array.from({ length: 4 }, (_, i) => pair(max('"').slice(0, -1) + String(i))));
      expect(new TextEncoder().encode(widest).length).toBe(2133);
      expect(4 * (2 + 2 * 255 + 3 + 26) + 5).toBe(2169);
      for (const accepted of [
        JSON.stringify([pair("https://a/")]),
        widest,
        // Non-canonical JSON within the bound: whitespace, and an escape that decodes to printable ASCII.
        ' [ [ "https://a/" , "2026-10-22T00:00:00.000Z" ] ] ',
        '[["https:\\/\\/a\\u002f","2026-10-22T00:00:00.000Z"]]',
        null,
      ]) {
        set("verified_links", accepted);
        expect(sql.exec("SELECT verified_links FROM local_accounts").one().verified_links).toBe(accepted);
      }
      const insert = (value: SqlStorageValue) =>
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, verified_links)
					VALUES ('100000000000000002', 'b@example.com', X'00', X'00', 'k', ?)`,
          value,
        );
      expect(() => insert("[]")).toThrow(REFUSED);
      expect(() => insert(`${JSON.stringify([pair("https://a/")])}\u0000`)).toThrow(REFUSED);
    });
  });
});

describe("0067_status_cards", () => {
  const NAME = "0067_status_cards";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const STATUS = "100000000000000002";
  const REFUSED = /status_cards: a value past its stored bound/;
  const TIME = "2026-10-23T00:00:00.000Z";

  it("adds an empty table that goes with its status, then bounds every column as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?1, 'https://remote.example/s/1', ?2, 'public', 'x', ?3)`,
        STATUS,
        ACCOUNT,
        TIME,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT count(*) AS n FROM status_cards").one().n).toBe(0);
      expect(
        sql.exec('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?)', "status_cards").toArray(),
      ).toEqual([{ table: "statuses", from: "status_id", to: "id", on_delete: "CASCADE" }]);
      expect(
        sql
          .exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'status_cards' AND sql IS NOT NULL")
          .toArray()
          .map((row) => row.name)
          .toSorted(byText),
      ).toEqual(["status_cards_claimed", "status_cards_due", "status_cards_expiry", "status_cards_fresh"]);
      const pending = () =>
        sql.exec(
          `INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, 'https://a.example/', 5, 5, 7)`,
          STATUS,
        );
      pending();
      const set = (column: string, value: SqlStorageValue) =>
        sql.exec(`UPDATE status_cards SET ${column} = ? WHERE status_id = ?`, value, STATUS);
      const url = (length: number) => `https://a.example/${"a".repeat(length - "https://a.example/".length)}`;
      // Each column's refusals in order: the storage class, the bytes, NUL, then the structure. TEXT affinity stores a
      // number as its text, so only a BLOB is another class there.
      const refused: [string, SqlStorageValue[]][] = [
        [
          "url",
          [
            blob("https://a.example/"),
            url(CARD_URL_LIMIT + 1),
            "https://a.example/\u0000",
            "http://a.example/",
            "https://",
            "https://a.example/é",
            "https://a.example/ b",
            ...[...'"<>\\^`{|}'].map((c) => `https://a.example/${c}`),
          ],
        ],
        // A numeric text is stored as its integer (INTEGER affinity), so only another text is refused.
        ["due_at", [-1, 1.5, "x", blob("5"), Number.MAX_SAFE_INTEGER + 1]],
        ["enqueued_at", [-1, 1.5, "x", null, Number.MAX_SAFE_INTEGER + 1]],
        ["claim", [-1, 2.5, "x", null]],
        ["attempts", [-1, CARD_MAX_ATTEMPTS + 1, "one", null]],
        ["generation", [-1, 0.5, "x", null]],
        ...Object.entries(CARD_TEXTS).map(([column, bytes]): [string, SqlStorageValue[]] => [
          column,
          [
            blob("a"),
            "a".repeat(bytes - 1),
            "a\u0000",
            // Within the raw bytes, past the escaped ones: each control escapes to six bytes.
            "\u0001".repeat(Math.floor((bytes - 2) / 6) + 1),
            null,
          ],
        ]),
        ...(["author_url", "provider_url"] as const).map((column): [string, SqlStorageValue[]] => [
          column,
          [
            blob(""),
            url(CARD_OPTIONAL_URL_LIMIT + 1),
            "https://a.example/\u0000",
            "ftp://a.example/",
            "http://",
            "https://a.example/<",
            null,
          ],
        ]),
        ["language", [blob("en"), "e", "mn-Mongo", "e\u0000", "en_US", "e1"]],
        ["published_at", [blob(TIME), "2026-10-23T00:00:00Z", "2026-10-23T24:00:00.000Z", `${TIME}\u0000`]],
      ];
      for (const [column, values] of refused) {
        for (const value of values) {
          const label = `${column} ${value instanceof ArrayBuffer ? "BLOB" : JSON.stringify(value)?.slice(0, 40)}`;
          // The BEFORE triggers run before NOT NULL is checked, so they refuse NULL too.
          expect(() => set(column, value), label).toThrow(REFUSED);
        }
      }
      for (const [column, accepted] of [
        ["url", url(CARD_URL_LIMIT)],
        ["due_at", Number.MAX_SAFE_INTEGER],
        ["claim", Number.MAX_SAFE_INTEGER],
        ["attempts", CARD_MAX_ATTEMPTS],
        ["author_url", ""],
        ["author_url", `http://a.example/${"a".repeat(CARD_OPTIONAL_URL_LIMIT - "http://a.example/".length)}`],
        ["provider_url", "https://a.example/x?y=z"],
        ["language", "mn-Mong"],
        ["language", null],
        ["published_at", TIME],
        ...Object.entries(CARD_TEXTS).flatMap(([column, bytes]) => [
          [column, "a".repeat(bytes - 2)],
          [column, "\u0001".repeat(Math.floor((bytes - 2) / 6))],
          [column, "\u{1f600}".repeat(Math.floor((bytes - 2) / 4))],
        ]),
      ] as [string, SqlStorageValue][]) {
        set(column, accepted);
        expect(sql.exec(`SELECT ${column} AS v FROM status_cards`).one().v, column).toBe(accepted);
      }
      // The structure: pending (due_at set) or attached (fetched_at set, with a title), never both or neither.
      expect(() => set("fetched_at", 9)).toThrow(/status_card_pending_or_attached/);
      expect(() =>
        sql.exec("UPDATE status_cards SET due_at = NULL, fetched_at = 9, title = '' WHERE status_id = ?", STATUS),
      ).toThrow(/status_card_attached_title/);
      sql.exec("UPDATE status_cards SET due_at = NULL, fetched_at = 9, title = 't' WHERE status_id = ?", STATUS);
      expect(() => set("fetched_at", Number.MAX_SAFE_INTEGER + 1)).toThrow(REFUSED);
      expect(() => set("due_at", 9)).toThrow(/status_card_pending_or_attached/);
      // An import passes the same triggers: a raw NUL after a valid value, a status id that is not a snowflake.
      sql.exec("DELETE FROM status_cards");
      const insert = (statusId: SqlStorageValue, link: string) =>
        sql.exec(
          "INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, ?, 5, 5, 7)",
          statusId,
          link,
        );
      expect(() => insert(STATUS, "https://a.example/\u0000junk")).toThrow(REFUSED);
      expect(() => insert(` ${STATUS.slice(1)}`, "https://a.example/")).toThrow(REFUSED);
      expect(() => insert("1000000000000000020", "https://a.example/")).toThrow(REFUSED);
      pending();
      sql.exec("DELETE FROM statuses WHERE id = ?", STATUS);
      expect(sql.exec("SELECT count(*) AS n FROM status_cards").one().n).toBe(0);
    });
  });
});

describe("0068_remote_field_verification", () => {
  const NAME = "0068_remote_field_verification";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const REFUSED = /remote_field_links: a value past its stored bound/;
  const TIME = "2026-10-23T00:00:00.000Z";
  const HREF = "https://site.example/";
  const LINKS = JSON.stringify([[0, HREF, null, 0]]);

  it("adds an empty table that goes with its account, then bounds every column as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT count(*) AS n FROM remote_field_links").one().n).toBe(0);
      expect(
        sql
          .exec('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?)', "remote_field_links")
          .toArray(),
      ).toEqual([{ table: "accounts", from: "account_id", to: "id", on_delete: "CASCADE" }]);
      expect(
        sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'remote_field_links' AND sql IS NOT NULL",
          )
          .toArray()
          .map((row) => row.name)
          .toSorted(byText),
      ).toEqual(["remote_field_links_due", "remote_field_links_expiry"]);
      const insert = (links: SqlStorageValue, accountId: SqlStorageValue = ACCOUNT, linkBack: SqlStorageValue = HREF) =>
        sql.exec(
          "INSERT INTO remote_field_links (account_id, link_back, links, generation) VALUES (?, ?, ?, 7)",
          accountId,
          linkBack,
          links,
        );
      insert(LINKS);
      const set = (column: string, value: SqlStorageValue) =>
        sql.exec(`UPDATE remote_field_links SET ${column} = ? WHERE account_id = ?`, value, ACCOUNT);
      const href = (bytes: number, tail = "a") =>
        `https://site.example/${tail.repeat((bytes - "https://site.example/".length) / tail.length)}`;
      const entry = (...e: unknown[]) => JSON.stringify([e]);
      const full = (bytes: number) =>
        JSON.stringify(
          Array.from({ length: REMOTE_VERIFIED_SHOWN }, (_, i) => [12 + i, href(bytes), TIME.slice(0, 24), 1]),
        );
      // Each column's refusals in order: the storage class, the bytes, NUL, then the structure. TEXT affinity stores a
      // number as its text, so only a BLOB is another class there.
      const refused: [string, SqlStorageValue[]][] = [
        [
          "link_back",
          [
            blob(HREF),
            "",
            `https://a.example/${"a".repeat(REMOTE_LINK_BACK_BYTES)}`,
            "https://a.example/\u0000",
            "https://a.example/\u0000junk",
            "ftp://a.example/",
            "https://a.example/é",
            "https://a.example/ b",
            null,
          ],
        ],
        [
          "links",
          [
            blob(LINKS),
            null,
            // Past the bytes, valid JSON: padding, then a raw NUL and more after a valid value (json_valid accepts it).
            LINKS + " ".repeat(REMOTE_FIELD_LINKS_BYTES),
            `${LINKS}\u0000junk`,
            '[[0,"https://site.example/",null,0]',
            // Valid JSON, not canonical: spaces, an escaped character, an integer written as a real.
            '[ [0,"https://site.example/",null,0]]',
            '[[0,"https:\\/\\/site.example\\/",null,0]]',
            '[[0.0,"https://site.example/",null,0]]',
            "[]",
            "{}",
            JSON.stringify(Array.from({ length: REMOTE_VERIFIED_SHOWN + 1 }, (_, i) => [i, HREF, null, 0])),
            entry(0, HREF, null),
            entry(0, HREF, null, 0, 0),
            entry("0", HREF, null, 0),
            entry(0, 1, null, 0),
            entry(0, HREF, 1, 0),
            entry(0, HREF, null, true),
            // The decoded elements: an href past its bytes, an escaped NUL (GLOB stops at it), non-ASCII, a space, an
            // astral character, each refused character, http, a bare prefix; a time not in the 24-byte form.
            entry(0, href(REMOTE_FIELD_LINK_BYTES + 1), null, 0),
            entry(0, `${HREF}\u0000`, null, 0),
            entry(0, `${HREF}é`, null, 0),
            entry(0, `${HREF} `, null, 0),
            entry(0, `${HREF}\u{1f600}`, null, 0),
            ...[...'"<>\\^`{|}'].map((c) => entry(0, `${HREF}${c}`, null, 0)),
            entry(0, "http://site.example/", null, 0),
            entry(0, "https://", null, 0),
            entry(0, HREF, "2026-10-23T00:00:00Z", 1),
            entry(0, HREF, "2026-10-23T24:00:00.000Z", 1),
            entry(0, HREF, `${TIME}\u0000`, 1),
            // The invariants: the index range and order, checked 0 or 1, a verified entry checked.
            entry(-1, HREF, null, 0),
            entry(16, HREF, null, 0),
            JSON.stringify([
              [3, HREF, null, 0],
              [3, HREF, null, 0],
            ]),
            JSON.stringify([
              [4, HREF, null, 0],
              [3, HREF, null, 0],
            ]),
            entry(0, HREF, null, 2),
            entry(0, HREF, TIME, 0),
          ],
        ],
        ["generation", [-1, 0.5, "x", null, Number.MAX_SAFE_INTEGER + 1]],
        ["claim", [-1, 2.5, "x", null]],
        ["attempts", [-1, 3, "one", null]],
        ["due_at", [-1, 1.5, "x", blob("5"), Number.MAX_SAFE_INTEGER + 1]],
        ["armed_at", [-1, 1.5, "x", Number.MAX_SAFE_INTEGER + 1]],
        ["hold_until", [-1, 1.5, "x", Number.MAX_SAFE_INTEGER + 1]],
        ["checked_at", [-1, 1.5, "x", Number.MAX_SAFE_INTEGER + 1]],
      ];
      for (const [column, values] of refused) {
        for (const value of values) {
          const label = `${column} ${value instanceof ArrayBuffer ? "BLOB" : JSON.stringify(value)?.slice(0, 60)}`;
          // The BEFORE triggers run before NOT NULL is checked, so they refuse NULL too.
          expect(() => set(column, value), label).toThrow(REFUSED);
        }
      }
      const accepted: [string, SqlStorageValue][] = [
        ["link_back", `http://a.example/${"a".repeat(REMOTE_LINK_BACK_BYTES - "http://a.example/".length)}`],
        ["links", full(REMOTE_FIELD_LINK_BYTES)],
        ["links", entry(15, HREF, TIME, 1)],
        ["links", entry(0, HREF, null, 1)],
        [
          "links",
          JSON.stringify([
            [0, HREF, null, 0],
            [1, HREF, TIME, 1],
          ]),
        ],
        ["generation", Number.MAX_SAFE_INTEGER],
        ["claim", Number.MAX_SAFE_INTEGER],
        ["attempts", 2],
        ["hold_until", Number.MAX_SAFE_INTEGER],
        ["checked_at", 0],
      ];
      for (const [column, value] of accepted) {
        set(column, value);
        expect(sql.exec(`SELECT ${column} AS v FROM remote_field_links`).one().v, column).toBe(value);
      }
      // The writer's maximum is the bound, exactly.
      expect(new TextEncoder().encode(full(REMOTE_FIELD_LINK_BYTES)).length).toBe(REMOTE_FIELD_LINKS_BYTES);
      // Armed: due_at and armed_at set together or neither.
      expect(() => set("due_at", 9)).toThrow(/remote_field_links_armed/);
      sql.exec("UPDATE remote_field_links SET due_at = 9, armed_at = 9 WHERE account_id = ?", ACCOUNT);
      expect(() => set("armed_at", null)).toThrow(/remote_field_links_armed/);
      // An import passes the same triggers: an account id that is not a snowflake.
      sql.exec("DELETE FROM remote_field_links");
      expect(() => insert(LINKS, ` ${ACCOUNT.slice(1)}`)).toThrow(REFUSED);
      expect(() => insert(LINKS, `${ACCOUNT}0`)).toThrow(REFUSED);
      expect(() => insert(LINKS, ACCOUNT, `${HREF}\u0000junk`)).toThrow(REFUSED);
      insert(LINKS);
      sql.exec("DELETE FROM accounts WHERE id = ?", ACCOUNT);
      expect(sql.exec("SELECT count(*) AS n FROM remote_field_links").one().n).toBe(0);
    });
  });
});

describe("0069_card_embeds", () => {
  const NAME = "0069_card_embeds";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const STATUS = "100000000000000002";
  const PENDING = "100000000000000003";
  const REFUSED = /status_cards: a value past its stored bound/;
  const ENDPOINT_REFUSED = /card_oembed_endpoints: a value past its stored bound/;
  const TIME = "2026-10-23T00:00:00.000Z";

  it("defaults the existing rows without rewriting them, then bounds every new column as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      for (const id of [STATUS, PENDING]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.example/s/' || ?1, ?2, 'public', 'x', ?3)`,
          id,
          ACCOUNT,
          TIME,
        );
      }
      sql.exec(
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at)
				VALUES (?, 'https://a.example/', 5, 7, 't', 9)`,
        STATUS,
      );
      sql.exec(
        "INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, 'https://a.example/', 5, 5, 7)",
        PENDING,
      );
      const before = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const after = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      const defaults = { card_type: 0, width: 0, height: 0, embed_src: "", iframe_width: null, iframe_height: null };
      expect(after).toEqual(before.map((row) => ({ ...row, ...defaults })));
      expect(
        sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'card_oembed_endpoints' AND sql IS NOT NULL",
          )
          .toArray()
          .map((row) => row.name),
      ).toEqual(["card_oembed_endpoints_expiry"]);
      expect(sql.exec("SELECT count(*) AS n FROM pragma_foreign_key_list('card_oembed_endpoints')").one().n).toBe(0);

      const set = (assignments: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(assignments);
        sql.exec(
          `UPDATE status_cards SET ${columns.map((c, i) => `${c} = ?${i + 2}`).join(", ")} WHERE status_id = ?1`,
          STATUS,
          ...Object.values(assignments),
        );
      };
      const src = (bytes: number, tail = "a") =>
        `https://v.example/${tail.repeat((bytes - "https://v.example/".length) / tail.length)}`;
      const video = (embed: SqlStorageValue) => ({ card_type: 2, embed_src: embed });
      // Each column's refusals in order: the storage class, the bytes, NUL, then the structure. A numeric text is
      // stored as its integer (INTEGER affinity), so only another text is refused.
      const refused: [string, Record<string, SqlStorageValue>[]][] = [
        ["card_type", [-1, 3, 1.5, "video", blob("2"), null].map((v) => ({ card_type: v }))],
        ...(["width", "height"] as const).map((column): [string, Record<string, SqlStorageValue>[]] => [
          column,
          [-1, CARD_DIMENSION_MAX + 1, 0.5, "x", blob("1"), null].map((v) => ({ [column]: v })),
        ]),
        [
          "embed_src",
          [
            blob(src(30)),
            src(CARD_EMBED_SRC_BYTES + 1),
            `${src(30)}\u0000`,
            `${src(30)}\u0000junk`,
            "httpfoo://x",
            "ftp://v.example/",
            "http://",
            `${src(30)}é`,
            `${src(30)} `,
            `${src(30)}\u{1f600}`,
            ...[...'"<>\\^`{|}'].map((c) => `${src(30)}${c}`),
            // Within the raw bytes, one byte past the escaped ones: each & escapes to five.
            `https://v.example/?${"&".repeat(Math.floor((CARD_EMBED_SRC_BYTES - 19) / 5) + 1)}`,
            null,
          ].map(video),
        ],
        ...(["iframe_width", "iframe_height"] as const).map((column): [string, Record<string, SqlStorageValue>[]] => [
          column,
          [-1, CARD_DIMENSION_MAX + 1, 0.5, "x", blob("1")].map((v) => ({ ...video(src(30)), [column]: v })),
        ]),
        // The invariants: a video without an embed, an embed without a video, iframe dimensions without an embed.
        [
          "invariants",
          [
            { card_type: 2 },
            { embed_src: src(30) },
            { card_type: 1, embed_src: src(30) },
            { iframe_width: 1 },
            { iframe_height: 1 },
          ],
        ],
      ];
      for (const [column, values] of refused) {
        for (const value of values) {
          const label = `${column} ${JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v))?.slice(0, 80)}`;
          expect(() => set(value), label).toThrow(REFUSED);
        }
      }
      const escapedBound = `https://v.example/?${"&".repeat(Math.floor((CARD_EMBED_SRC_BYTES - 19) / 5))}`;
      for (const accepted of [
        { card_type: 1, width: CARD_DIMENSION_MAX, height: 0 },
        { card_type: 0, width: 0, height: CARD_DIMENSION_MAX },
        { ...video(src(CARD_EMBED_SRC_BYTES)), iframe_width: CARD_DIMENSION_MAX, iframe_height: 0 },
        { ...video(`http://v.example/'a`), iframe_width: null, iframe_height: null },
        video(escapedBound),
        { card_type: 0, embed_src: "", iframe_width: null, iframe_height: null },
      ] as Record<string, SqlStorageValue>[]) {
        set(accepted);
        const columns = Object.keys(accepted).join(", ");
        expect(sql.exec(`SELECT ${columns} FROM status_cards WHERE status_id = ?`, STATUS).one()).toEqual(accepted);
      }
      // The escaped bound with its & at most: 512 bytes once & becomes &amp;.
      expect(escapedBound.length + 4 * (escapedBound.split("&").length - 1)).toBeLessThanOrEqual(CARD_EMBED_SRC_BYTES);
      // An import passes the same triggers: a video row without an embed.
      sql.exec("DELETE FROM status_cards WHERE status_id = ?", PENDING);
      expect(() =>
        sql.exec(
          `INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation, card_type)
					VALUES (?, 'https://a.example/', 5, 5, 7, 2)`,
          PENDING,
        ),
      ).toThrow(REFUSED);

      // card_oembed_endpoints: each column's refusals in order, then what it accepts.
      const TEMPLATE = "https://e.example/oembed?url={url}&format=json";
      const endpoint = (domain: SqlStorageValue, template: SqlStorageValue, expires: SqlStorageValue) =>
        sql.exec(
          "INSERT INTO card_oembed_endpoints (domain, template, expires_at) VALUES (?, ?, ?)",
          domain,
          template,
          expires,
        );
      const template = (bytes: number) =>
        `https://e.example/o?url={url}&x=${"a".repeat(bytes - "https://e.example/o?url={url}&x=".length)}`;
      expect(template(OEMBED_TEMPLATE_BYTES)).toHaveLength(OEMBED_TEMPLATE_BYTES);
      const refusedEndpoints: [SqlStorageValue, SqlStorageValue, SqlStorageValue][] = [
        ...[
          blob("a.example"),
          "",
          "a".repeat(254),
          "a.example\u0000",
          "A.example",
          "a_b.example",
          "é.example",
          null,
        ].map((domain): [SqlStorageValue, SqlStorageValue, SqlStorageValue] => [domain, TEMPLATE, 1]),
        // The storage class (TEXT affinity stores a number as its text) and NOT NULL, then each refused fixture of
        // the stored rule (test/oembed-template-fixtures.ts).
        ...[blob(TEMPLATE), null, ...TEMPLATE_FIXTURES.filter(([, accepted]) => !accepted).map(([t]) => t)].map(
          (t): [SqlStorageValue, SqlStorageValue, SqlStorageValue] => ["a.example", t, 1],
        ),
        ...[-1, 1.5, "x", blob("1"), Number.MAX_SAFE_INTEGER + 1, null].map(
          (expires): [SqlStorageValue, SqlStorageValue, SqlStorageValue] => ["a.example", TEMPLATE, expires],
        ),
      ];
      for (const [domain, t, expires] of refusedEndpoints) {
        const label = JSON.stringify([domain, t, expires], (_k, v: unknown) =>
          v instanceof ArrayBuffer ? "BLOB" : v,
        ).slice(0, 80);
        expect(() => endpoint(domain, t, expires), label).toThrow(ENDPOINT_REFUSED);
      }
      for (const [i, [t]] of TEMPLATE_FIXTURES.filter(([, accepted]) => accepted).entries()) {
        endpoint(`f${i}.example`, t, 1);
      }
      sql.exec("DELETE FROM card_oembed_endpoints WHERE domain GLOB 'f*'");
      endpoint("a".repeat(253), template(OEMBED_TEMPLATE_BYTES), Number.MAX_SAFE_INTEGER);
      endpoint("xn--bcher-kva.example", "https://e.example/o?a={url}&b={url}", 0);
      expect(() =>
        sql.exec(
          "UPDATE card_oembed_endpoints SET template = 'https://e.example/' WHERE domain = 'xn--bcher-kva.example'",
        ),
      ).toThrow(ENDPOINT_REFUSED);
      expect(sql.exec("SELECT count(*) AS n FROM card_oembed_endpoints").one().n).toBe(2);
    });
  });
});

describe("0070_card_images", () => {
  const NAME = "0070_card_images";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const STATUS = "100000000000000002";
  const PENDING = "100000000000000003";
  const IMAGE = "100000000000000009";
  const TOKEN = "a".repeat(43);
  const REFUSED = /status_cards: a value past its stored bound/;
  const IMAGE_REFUSED = /card_images: a value past its stored bound/;
  const TIME = "2026-10-23T00:00:00.000Z";
  const label = (value: unknown) =>
    JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v))?.slice(0, 80);

  it("defaults the existing rows without rewriting them, then bounds every new column as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      for (const id of [STATUS, PENDING]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.example/s/' || ?1, ?2, 'public', 'x', ?3)`,
          id,
          ACCOUNT,
          TIME,
        );
      }
      sql.exec(
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, card_type, embed_src)
				VALUES (?, 'https://a.example/', 5, 7, 't', 9, 2, 'https://v.example/e')`,
        STATUS,
      );
      sql.exec(
        "INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, 'https://a.example/', 5, 5, 7)",
        PENDING,
      );
      const before = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const after = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      expect(after).toEqual(before.map((row) => ({ ...row, image_url: "", image_id: null, image_description: "" })));
      const indexes = (table: string) =>
        sql
          .exec(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
            table,
          )
          .toArray();
      expect(indexes("card_images").map((row) => row.name)).toEqual([
        "card_images_due",
        "card_images_expiry",
        "card_images_pending",
        "card_images_stored",
        "card_images_stored_id",
        "card_images_token",
      ]);
      expect(indexes("card_images").find((row) => row.name === "card_images_token")?.sql).toMatch(
        /^CREATE UNIQUE INDEX/,
      );
      expect(indexes("status_cards").map((row) => row.name)).toContain("status_cards_image");
      expect(sql.exec("SELECT count(*) AS n FROM pragma_foreign_key_list('card_images')").one().n).toBe(0);

      // status_cards: each new column's refusals in order (the storage class, the bytes, NUL, the structure), the
      // strict https fixtures included, then the invariant: no image id without an image URL.
      const set = (assignments: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(assignments);
        sql.exec(
          `UPDATE status_cards SET ${columns.map((c, i) => `${c} = ?${i + 2}`).join(", ")} WHERE status_id = ?1`,
          STATUS,
          ...Object.values(assignments),
        );
      };
      const url = (bytes: number) => `https://i.example/${"a".repeat(bytes - "https://i.example/".length)}`;
      const strict = ["http://x", "httpsfoo://x", "https://", "httpfoo://x", "ftp://i.example/"];
      const refused: Record<string, SqlStorageValue>[] = [
        ...[
          blob(url(30)),
          null,
          url(2049),
          `${url(30)}\u0000`,
          `${url(30)}\u0000junk`,
          ...strict,
          `${url(30)}é`,
          `${url(30)} `,
          ...[...'"<>\\^`{|}'].map((c) => `${url(30)}${c}`),
        ].map((v) => ({ image_url: v })),
        ...[blob(IMAGE), 1, IMAGE.slice(1), `${IMAGE}0`, `${IMAGE.slice(1)}\u0000`, `10000000000000000x`].map((v) => ({
          image_url: url(30),
          image_id: v,
        })),
        ...[
          blob("x"),
          null,
          "a".repeat(CARD_IMAGE_DESCRIPTION_JSON_BYTES - 1),
          "a\u0000",
          '"'.repeat(CARD_IMAGE_DESCRIPTION_JSON_BYTES / 2),
        ].map((v) => ({ image_description: v })),
        { image_url: "", image_id: IMAGE },
      ];
      for (const value of refused) {
        expect(() => set(value), label(value)).toThrow(REFUSED);
      }
      for (const accepted of [
        { image_url: url(2048), image_id: IMAGE, image_description: "a".repeat(CARD_IMAGE_DESCRIPTION_JSON_BYTES - 2) },
        {
          image_url: url(30),
          image_id: null,
          image_description: '"'.repeat(CARD_IMAGE_DESCRIPTION_JSON_BYTES / 2 - 1),
        },
        { image_url: "", image_id: null, image_description: "" },
      ] as Record<string, SqlStorageValue>[]) {
        set(accepted);
        const columns = Object.keys(accepted).join(", ");
        expect(sql.exec(`SELECT ${columns} FROM status_cards WHERE status_id = ?`, STATUS).one()).toEqual(accepted);
      }

      // card_images: each column's refusals in order, then the invariants, then what it accepts.
      const pending = { id: IMAGE, source_url: url(30), due_at: 1, enqueued_at: 1, claim: 0, attempts: 0 };
      const stored = { ...pending, due_at: null, token: TOKEN, width: 1, height: 1, stored_at: 1 };
      const insert = (row: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO card_images (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
        sql.exec("DELETE FROM card_images");
      };
      const counters = (column: string, max: number, nullable: boolean) =>
        [-1, max + 1, 1.5, "x", blob("1"), ...(nullable ? [] : [null])].map((v) => ({ ...pending, [column]: v }));
      const refusedImages: Record<string, SqlStorageValue>[] = [
        ...[blob(IMAGE), 1, IMAGE.slice(1), `${IMAGE}\u0000`, null].map((v) => ({ ...pending, id: v })),
        ...[blob(url(30)), null, url(2049), `${url(30)}\u0000`, ...strict, `${url(30)}é`].map((v) => ({
          ...pending,
          source_url: v,
        })),
        ...counters("due_at", Number.MAX_SAFE_INTEGER, true),
        ...counters("enqueued_at", Number.MAX_SAFE_INTEGER, false),
        ...counters("claim", Number.MAX_SAFE_INTEGER, false),
        ...counters("attempts", 2, false),
        ...[
          blob(TOKEN),
          "a".repeat(31),
          "a".repeat(65),
          `${"a".repeat(40)}\u0000`,
          `${"a".repeat(40)}=`,
          `${"a".repeat(40)}/`,
        ].map((v) => ({ ...stored, token: v })),
        ...(["width", "height"] as const).flatMap((column) =>
          [0, CARD_IMAGE_EDGE_MAX + 1, 1.5, "x", blob("1")].map((v) => ({ ...stored, [column]: v })),
        ),
        ...[blob("LEHV6nWB2yk8"), "LEHV6nWB2yk", "LEHV6nWB2yk8\u0000", "LEHV6nWB2yk8 "].map((v) => ({
          ...stored,
          blurhash: v,
        })),
        ...counters("stored_at", Number.MAX_SAFE_INTEGER, true).map((row) => ({
          ...row,
          due_at: null,
          token: TOKEN,
          width: 1,
          height: 1,
        })),
        // The invariants: neither or both of due_at and stored_at; a stored row without its token or size; a pending
        // row with any of them.
        { ...pending, due_at: null },
        { ...pending, stored_at: 1 },
        { ...stored, token: null },
        { ...stored, width: null },
        { ...stored, height: null },
        { ...pending, token: TOKEN },
        { ...pending, width: 1 },
        { ...pending, height: 1 },
        { ...pending, blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj" },
      ];
      for (const value of refusedImages) {
        expect(() => insert(value), label(value)).toThrow(IMAGE_REFUSED);
      }
      for (const accepted of [
        pending,
        { ...pending, attempts: 2, claim: Number.MAX_SAFE_INTEGER, due_at: Number.MAX_SAFE_INTEGER },
        stored,
        { ...stored, token: "a".repeat(64), width: CARD_IMAGE_EDGE_MAX, height: CARD_IMAGE_EDGE_MAX },
        { ...stored, token: `${"A".repeat(31)}_-`, blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj" },
      ]) {
        insert(accepted);
      }
      // The stored tokens are unique.
      sql.exec(
        "INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at) VALUES (?, ?, 1, ?, 1, 1, 1)",
        IMAGE,
        url(30),
        TOKEN,
      );
      expect(() =>
        sql.exec(
          "INSERT INTO card_images (id, source_url, enqueued_at, token, width, height, stored_at) VALUES (?, ?, 1, ?, 1, 1, 1)",
          "100000000000000010",
          url(30),
          TOKEN,
        ),
      ).toThrow(/UNIQUE/);
    });
  });
});

describe("0071_link_trends", () => {
  const NAME = "0071_link_trends";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const STATUS = "100000000000000002";
  const PENDING = "100000000000000003";
  const REFUSED = /status_cards: a value past its stored bound/;
  const TIME = "2026-10-23T00:00:00.000Z";
  const label = (value: unknown) =>
    JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v))?.slice(0, 80);
  const url = (bytes: number) => `https://l.example/${"a".repeat(bytes - "https://l.example/".length)}`;
  const strict = ["http://x", "httpsfoo://x", "https://", "httpfoo://x", "ftp://l.example/"];
  const badUrls = (bound: number): SqlStorageValue[] => [
    blob(url(30)),
    null,
    url(bound + 1),
    `${url(30)}\u0000`,
    `${url(30)}\u0000junk`,
    ...strict,
    `${url(30)}é`,
    `${url(30)}\u{1f600}`,
    `${url(30)} `,
    ...[...'"<>\\^`{|}'].map((c) => `${url(30)}${c}`),
  ];

  it("is not declared foreignKeys: 'unchanged', and keeps each GLOB pattern within 50 bytes", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect([MAX_TREND_LINKS, MAX_TREND_REVIEWS, LINK_DOMAIN_BYTES]).toEqual([250, 10_000, 253]);
    for (const [, pattern] of (MIGRATIONS[at]?.sql ?? "").matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  async function migrated(state: DurableObjectState) {
    const sql = state.storage.sql;
    await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
      ACCOUNT,
    );
    for (const id of [STATUS, PENDING]) {
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?1, 'https://remote.example/s/' || ?1, ?2, 'public', 'x', ?3)`,
        id,
        ACCOUNT,
        TIME,
      );
    }
    sql.exec(
      `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, card_type, embed_src)
			VALUES (?, 'https://a.example/', 5, 7, 't', 9, 2, 'https://v.example/e')`,
      STATUS,
    );
    sql.exec(
      "INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, 'https://a.example/', 5, 5, 7)",
      PENDING,
    );
    const before = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
    expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
    return { sql, before };
  }

  it("defaults the existing rows without rewriting them, then bounds every new column as stored", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const { sql, before } = await migrated(state);
      const after = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      expect(after).toEqual(before.map((row) => ({ ...row, link_type: 0, final_url: "", public: 0 })));
      const indexes = (table: string) =>
        sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
            table,
          )
          .toArray()
          .map((row) => row.name);
      expect(indexes("status_cards")).toContain("status_cards_public_link");
      expect(indexes("statuses")).toContain("statuses_public_boosts");
      expect(indexes("trend_links")).toEqual(["trend_links_listed"]);
      for (const table of ["trend_links", "link_trend_reviews", "link_provider_reviews"]) {
        expect(sql.exec(`SELECT count(*) AS n FROM pragma_foreign_key_list('${table}')`).one().n).toBe(0);
      }

      const set = (assignments: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(assignments);
        sql.exec(
          `UPDATE status_cards SET ${columns.map((c, i) => `${c} = ?${i + 2}`).join(", ")} WHERE status_id = ?1`,
          STATUS,
          ...Object.values(assignments),
        );
      };
      // Each new column's refusals in order (the storage class, the bytes, NUL, the structure). A numeric text is
      // stored as its integer (INTEGER affinity), so only another text is refused.
      const refused: Record<string, SqlStorageValue>[] = [
        ...[-1, 2, 0.5, "article", blob("1"), null].map((v) => ({ link_type: v })),
        ...badUrls(CARD_URL_LIMIT).map((v) => ({ final_url: v })),
        ...[-1, 2, 0.5, "public", blob("1"), null].map((v) => ({ public: v })),
      ];
      for (const value of refused) {
        expect(() => set(value), label(value)).toThrow(REFUSED);
      }
      // The twins: each value at its bound, and an article that is a video (link_type is independent of the type).
      for (const accepted of [
        { link_type: 1, final_url: url(CARD_URL_LIMIT), public: 1 },
        { link_type: 0, final_url: "https://l.example/'a~!", public: 0 },
        { link_type: 1, final_url: "", public: 0 },
      ] as Record<string, SqlStorageValue>[]) {
        set(accepted);
        const columns = Object.keys(accepted).join(", ");
        expect(sql.exec(`SELECT ${columns} FROM status_cards WHERE status_id = ?`, STATUS).one()).toEqual(accepted);
      }
      expect(sql.exec("SELECT card_type FROM status_cards WHERE status_id = ?", STATUS).one().card_type).toBe(2);
    });
  });

  it("holds public = 1 only on an attached row with a final URL under a public status, imports included", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const { sql } = await migrated(state);
      const FINAL = "https://l.example/final";
      const attach = (visibility: string, row: Record<string, SqlStorageValue>) => {
        sql.exec("DELETE FROM status_cards WHERE status_id = ?", STATUS);
        sql.exec("UPDATE statuses SET visibility = ? WHERE id = ?", visibility, STATUS);
        const columns = { status_id: STATUS, url: "https://a.example/", enqueued_at: 5, generation: 7, ...row };
        sql.exec(
          `INSERT INTO status_cards (${Object.keys(columns).join(", ")})
					VALUES (${Object.keys(columns)
            .map(() => "?")
            .join(", ")})`,
          ...Object.values(columns),
        );
      };
      const attached = { title: "t", fetched_at: 9, final_url: FINAL, public: 1 };
      // The public twin is stored, and so is public = 0 on a row that would qualify (it only hides).
      attach("public", attached);
      attach("public", { ...attached, public: 0 });
      for (const visibility of ["unlisted", "private", "direct"]) {
        attach(visibility, { ...attached, public: 0 });
        expect(() => attach(visibility, attached), visibility).toThrow(REFUSED);
      }
      // A pending row, and an attached one without a final URL.
      expect(() => attach("public", { due_at: 5, final_url: FINAL, public: 1 })).toThrow(REFUSED);
      attach("public", { due_at: 5, final_url: FINAL, public: 0 });
      expect(() => attach("public", { ...attached, final_url: "" })).toThrow(REFUSED);
      // The update trigger judges the resulting row: public kept on a row whose status is no longer public.
      attach("public", attached);
      sql.exec("UPDATE statuses SET visibility = 'unlisted' WHERE id = ?", STATUS);
      expect(() => sql.exec("UPDATE status_cards SET public = 1 WHERE status_id = ?", STATUS)).toThrow(REFUSED);
      expect(() => sql.exec("UPDATE status_cards SET title = 'u' WHERE status_id = ?", STATUS)).toThrow(REFUSED);
      sql.exec("UPDATE status_cards SET public = 0 WHERE status_id = ?", STATUS);
      expect(sql.exec("SELECT public FROM status_cards WHERE status_id = ?", STATUS).one().public).toBe(0);
    });
  });

  it("bounds trend_links and the reviews as stored, and caps only new keys", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const { sql } = await migrated(state);
      const LINK_REFUSED = /trend_links: a value past its stored bound/;
      const link: Record<string, SqlStorageValue> = {
        url: url(30),
        domain: "l.example",
        language: "en",
        score: 1,
        max_score: 2,
        max_score_at: TIME,
      };
      const insert = (table: string, row: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
        sql.exec(`DELETE FROM ${table}`);
      };
      const domain = (bytes: number) => `${"a".repeat(bytes - ".example".length)}.example`;
      const badDomains: SqlStorageValue[] = [
        blob("l.example"),
        null,
        "ab",
        domain(LINK_DOMAIN_BYTES + 1),
        "l.example\u0000",
        "l\u0000.example",
        "L.example",
        "l_x.example",
        "é.example",
        "\u{1f600}.example",
        "example",
        ".l.example",
        "l.example.",
        "l..example",
        "l.example:443",
      ];
      const badTimes: SqlStorageValue[] = [
        blob(TIME),
        null,
        `${TIME} `,
        "2026-10-23T24:00:00.000Z",
        "2026-10-23 00:00:00.000Z",
        "\u0000",
      ];
      const refusedLinks: Record<string, SqlStorageValue>[] = [
        ...badUrls(CARD_URL_LIMIT).map((v) => ({ ...link, url: v })),
        ...badDomains.map((v) => ({ ...link, domain: v })),
        ...[blob("en"), "e", "mn-Mongx", "e\u0000", "en_US", "é"].map((v) => ({ ...link, language: v })),
        ...[-1, TREND_SCORE_MAX * 10, "x", blob("1")].map((v) => ({ ...link, score: v, max_score: TREND_SCORE_MAX })),
        ...[0.5, TREND_SCORE_MAX * 10, "x", blob("1")].map((v) => ({ ...link, max_score: v })),
        ...badTimes.map((v) => ({ ...link, max_score_at: v })),
      ];
      for (const value of refusedLinks) {
        expect(() => insert("trend_links", value), label(value)).toThrow(LINK_REFUSED);
      }
      for (const accepted of [
        link,
        { ...link, url: url(CARD_URL_LIMIT), domain: domain(LINK_DOMAIN_BYTES), language: null },
        { ...link, language: "mn-Mong", score: 0, max_score: 0 },
        { ...link, score: TREND_SCORE_MAX, max_score: TREND_SCORE_MAX, domain: "xn--bcher-kva.example" },
      ]) {
        insert("trend_links", accepted);
      }
      for (const [table, key, good, bad] of [
        ["link_trend_reviews", "url", url(CARD_URL_LIMIT), badUrls(CARD_URL_LIMIT)],
        ["link_provider_reviews", "domain", domain(LINK_DOMAIN_BYTES), badDomains],
      ] as const) {
        const REVIEW_REFUSED = new RegExp(`${table}: a value past its stored bound`);
        const row: Record<string, SqlStorageValue> = { [key]: good, trendable: 1, reviewed_at: TIME };
        for (const value of [
          ...bad.map((v) => ({ ...row, [key]: v })),
          ...[-1, 2, 0.5, "x", blob("1"), null].map((v) => ({ ...row, trendable: v })),
          ...badTimes.map((v) => ({ ...row, reviewed_at: v })),
        ]) {
          expect(() => insert(table, value), label(value)).toThrow(REVIEW_REFUSED);
        }
        insert(table, row);
        insert(table, { ...row, trendable: 0 });
      }

      // The caps refuse a new key only: full, a stored key still updates and upserts.
      const caps = [
        ["trend_links", "url", MAX_TREND_LINKS],
        ["link_trend_reviews", "url", MAX_TREND_REVIEWS],
        ["link_provider_reviews", "domain", MAX_TREND_REVIEWS],
      ] as const;
      for (const [table, key, max] of caps) {
        const links = table === "trend_links";
        const columns = links
          ? "url, domain, language, score, max_score, max_score_at"
          : `${key}, trendable, reviewed_at`;
        const keyOf = key === "domain" ? "'d' || i || '.example'" : "'https://l.example/' || i";
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO ${table} (${columns}) SELECT ${keyOf}, ${links ? "'l.example', NULL, 1, 1, ?2" : "1, ?2"} FROM n`,
          max,
          TIME,
        );
        const [first, fresh] =
          key === "domain" ? ["d1.example", "new.example"] : ["https://l.example/1", "https://l.example/new"];
        const values = links ? "?1, 'l.example', NULL, 2, 2, ?2" : "?1, 0, ?2";
        expect(() => sql.exec(`INSERT INTO ${table} (${columns}) VALUES (${values})`, fresh, TIME)).toThrow(
          new RegExp(`${table}: more than ${max}`),
        );
        sql.exec(`INSERT OR REPLACE INTO ${table} (${columns}) VALUES (${values})`, first, TIME);
        sql.exec(`UPDATE ${table} SET ${links ? "score = 1" : "trendable = 1"} WHERE ${key} = ?`, first);
        expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n).toBe(max);
      }
    });
  }, 60_000);
});

describe("0072_activity_tracking", () => {
  const NAME = "0072_activity_tracking";
  const at = NAMES.indexOf(NAME);
  const SETTING = /instance_settings: a value past its stored bound/;
  const label = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v));

  it("is not declared foreignKeys: 'unchanged', and keeps each GLOB pattern within 50 bytes", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect(ACTIVITY_VALUE_MAX).toBe(1e12);
    expect(Object.keys(ACTIVITY_SETTING_BOUNDS)).toEqual(["activity_api_enabled"]);
    for (const [, pattern] of (MIGRATIONS[at]?.sql ?? "").matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("deletes an activity_api_enabled row past its bound that a pre-0072 Store holds, and keeps one within it", async () => {
    for (const [value, kept] of [
      ["on", false],
      ["TRUE", false],
      [blob("true"), false],
      [1, false],
      ["true", true],
      ["false", true],
    ] as const) {
      const store = freshStore();
      await runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        sql.exec(
          "INSERT INTO instance_settings (name, value) VALUES ('activity_api_enabled', ?), ('title', 'Herd')",
          value,
        );
        expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
          ok: true,
          applied: [NAME],
        });
        expect(sql.exec("SELECT name, value FROM instance_settings ORDER BY name").toArray(), label(value)).toEqual([
          ...(kept ? [{ name: "activity_api_enabled", value }] : []),
          { name: "title", value: "Herd" },
        ]);
      });
    }
  });

  it("bounds the setting on insert, update, rename and upsert, for this name only", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      const NAME_ = "activity_api_enabled";
      for (const value of ["true", "false"]) {
        sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", NAME_, value);
        sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", value, NAME_);
        expect(storedSetting(NAME_, value)).toBe(value);
      }
      for (const value of ["on", "", "TRUE", "true ", "1", blob("true"), 1, null]) {
        expect(
          () => sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", NAME_, value),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
        expect(
          () => sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", value, NAME_),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
        expect(
          () =>
            sql.exec(
              "INSERT INTO instance_settings (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = ?2",
              NAME_,
              value,
            ),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
      }
      expect(storedSetting(NAME_, "yes")).toBeNull();
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'on')");
      expect(() =>
        sql.exec("UPDATE instance_settings SET name = 'activity_api_enabled' WHERE name = 'domain'"),
      ).toThrow(SETTING);
      expect(sql.exec("SELECT value FROM instance_settings WHERE name = 'activity_api_enabled'").one().value).toBe(
        "false",
      );
    });
  });

  it("bounds the counts and the logins as stored, on insert, update and upsert", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      const ID = "100000000000000001";
      const badDays: SqlStorageValue[] = [
        "2026-10-123",
        "2026-10-1",
        "2026-10-1\u0000",
        "2026-10\u000012",
        "2026-02-30",
        "2026/10/12",
        "+026-10-12",
        blob("2026-10-12"),
        20261012,
        null,
      ];
      const count = (kind: SqlStorageValue, day: SqlStorageValue, value: SqlStorageValue) =>
        sql.exec("INSERT INTO activity_counts (kind, day, value) VALUES (?, ?, ?)", kind, day, value);
      const login = (day: SqlStorageValue, id: SqlStorageValue) =>
        sql.exec("INSERT INTO activity_logins (day, account_id) VALUES (?, ?)", day, id);
      const refused = /CHECK constraint failed|NOT NULL/;
      for (const kind of ["logins", "Statuses", blob("statuses"), null]) {
        expect(() => count(kind, "2026-10-12", 1), label(kind)).toThrow(refused);
      }
      for (const day of badDays) {
        expect(() => count("statuses", day, 1), label(day)).toThrow(refused);
        expect(() => login(day, ID), label(day)).toThrow(refused);
      }
      for (const value of [0, -1, ACTIVITY_VALUE_MAX + 1, 1.5, "x", blob("1"), null]) {
        expect(() => count("statuses", "2026-10-12", value), label(value)).toThrow(refused);
      }
      for (const id of [
        "10000000000000001",
        "1000000000000000001",
        "10000000000000000a",
        "10000000000000000\u0000",
        blob(ID),
        null,
      ]) {
        expect(() => login("2026-10-12", id), label(id)).toThrow(refused);
      }
      // The twins at the bounds.
      for (const day of ["0000-01-01", "9999-12-31", "2024-02-29"]) {
        count("statuses", day, 1);
        count("registrations", day, ACTIVITY_VALUE_MAX);
        login(day, ID);
      }
      // A numeric text takes the INTEGER column's affinity and passes as stored; a REAL id reads as text that is not
      // 18 digits.
      count("statuses", "2026-10-12", "7");
      expect(sql.exec("SELECT typeof(value) AS t FROM activity_counts WHERE day = '2026-10-12'").one().t).toBe(
        "integer",
      );
      expect(() => login("2026-10-12", 1e17)).toThrow(refused);
      login("2026-10-12", ID);
      // Updates and upserts are held to the same CHECKs.
      expect(() => sql.exec("UPDATE activity_counts SET value = 0 WHERE day = '2026-10-12'")).toThrow(refused);
      expect(() => sql.exec("UPDATE activity_counts SET day = '2026-02-30' WHERE day = '2026-10-12'")).toThrow(refused);
      expect(() =>
        sql.exec(
          "INSERT INTO activity_counts (kind, day, value) VALUES ('statuses', '2026-10-12', 1) ON CONFLICT (kind, day) DO UPDATE SET value = value + ?",
          ACTIVITY_VALUE_MAX,
        ),
      ).toThrow(refused);
      expect(() => sql.exec("UPDATE activity_logins SET account_id = 'x' WHERE day = '2026-10-12'")).toThrow(refused);
      expect(sql.exec("SELECT count(*) AS n FROM pragma_foreign_key_list(?)", "activity_logins").one().n).toBe(0);
    });
  });
});

describe("0073_actor_document_revision", () => {
  const NAME = "0073_actor_document_revision";
  const at = NAMES.indexOf(NAME);
  const REMOTE = "100000000000000001";
  const LOCAL = "100000000000000002";
  const REFUSED = /accounts: document_revision past its stored bound/;

  it("is declared foreignKeys: 'unchanged'", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(DOCUMENT_REVISION_MAX).toBe(2 ** 53 - 1);
  });

  it("reads 0 on the rows a pre-0073 Store holds, then bounds the revision on insert and update", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.test/users/a', 'a', 'remote.test'),
					(?2, 'https://kopje.test/ap/users/b', 'b', NULL)`,
        REMOTE,
        LOCAL,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql
          .exec("SELECT id, document_revision AS r, typeof(document_revision) AS t FROM accounts ORDER BY id")
          .toArray(),
      ).toEqual([
        { id: REMOTE, r: 0, t: "integer" },
        { id: LOCAL, r: 0, t: "integer" },
      ]);
      const update = (value: SqlStorageValue) =>
        sql.exec("UPDATE accounts SET document_revision = ? WHERE id = ?", value, REMOTE);
      let n = 3;
      const insert = (value: SqlStorageValue) =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, document_revision) VALUES (?, ?, 'c', 'remote.test', ?)",
          `1000000000000000${10 + n}`,
          `https://remote.test/users/c${n++}`,
          value,
        );
      const last = () => `1000000000000000${10 + n - 1}`;
      // The extrema, and what INTEGER affinity stores as an integer: numeric text (read up to a NUL) and an integral
      // REAL.
      for (const [value, stored] of [
        [0, 0],
        [DOCUMENT_REVISION_MAX, DOCUMENT_REVISION_MAX],
        ["6\u0000x", 6],
        ["7", 7],
        [8.0, 8],
      ] as const) {
        update(value);
        expect(sql.exec("SELECT document_revision AS r FROM accounts WHERE id = ?", REMOTE).one().r).toBe(stored);
        insert(value);
        expect(
          sql
            .exec("SELECT document_revision AS r, typeof(document_revision) AS t FROM accounts WHERE id = ?", last())
            .one(),
        ).toEqual({ r: stored, t: "integer" });
      }
      // In order: a text, a NUL in a text, a REAL that is not integral, a BLOB, NULL, below 0 and past 2^53 - 1.
      for (const [name, value] of [
        ["a text", "x"],
        ["a NUL first", "\u00007"],
        ["a REAL", 1.5],
        ["a BLOB", new Uint8Array([55]).buffer],
        ["NULL", null],
        ["below 0", -1],
        ["past the bound", 2 ** 53],
      ] as [string, SqlStorageValue][]) {
        expect(() => update(value), name).toThrow(REFUSED);
        expect(() => insert(value), name).toThrow(REFUSED);
      }
      expect(sql.exec("SELECT document_revision AS r FROM accounts WHERE id = ?", REMOTE).one().r).toBe(8);
    });
  });
});

describe("0074_last_status_lookup", () => {
  const NAME = "0074_last_status_lookup";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";

  // The rows the hide of the account's last status reads (its trigger's lookup included), with 50,000 newer direct
  // statuses grown after ANALYZE, through the migrations up to `upto`; and the last status it leaves.
  async function hideReads(upto: number): Promise<{ read: number; last: string | null }> {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, upto)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.test/users/a', 'a', 'remote.test')",
        ACCOUNT,
      );
      const status = (id: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.test/s/' || ?1, ?2, 'public', '', '2026-10-12T00:00:00.000Z')`,
          id,
          ACCOUNT,
        );
      status("200000000000000001");
      status("200000000000000002");
      sql.exec("ANALYZE");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT printf('3%017d', i), 'https://remote.test/d/' || i, ?, 'direct', '', '2026-10-12T00:00:00.000Z' FROM n`,
        ACCOUNT,
      );
      // Statistics as stale as they come: statuses_feed taken for one account's every row, statuses_account for a
      // selective key, so an unpinned lookup walks statuses_account past every newer direct status.
      sql.exec("UPDATE sqlite_stat1 SET stat = '100000 100000 1' WHERE idx = 'statuses_feed'");
      sql.exec("UPDATE sqlite_stat1 SET stat = '100000 2 1' WHERE idx = 'statuses_account'");
      sql.exec("ANALYZE sqlite_schema");
      const cursor = sql.exec("UPDATE statuses SET visibility = 'direct' WHERE id = '200000000000000002'");
      cursor.toArray();
      const last = sql.exec<{ id: string | null }>("SELECT last_status_id AS id FROM accounts WHERE id = ?", ACCOUNT);
      return { read: cursor.rowsRead, last: last.one().id };
    });
  }

  it("moves the last status back by a seek of statuses_feed past newer direct ones, under stale statistics", async () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    const before = await hideReads(at);
    const after = await hideReads(at + 1);
    console.info({ event: "migration-0074.hide", before: before.read, after: after.read });
    expect(before.last).toBe("200000000000000001");
    expect(after.last).toBe("200000000000000001");
    expect(before.read).toBeGreaterThan(50_000);
    expect(after.read).toBeLessThanOrEqual(10);
  }, 120_000);
});

describe("0075_boost_withdrawal", () => {
  const NAME = "0075_boost_withdrawal";
  const at = NAMES.indexOf(NAME);
  const [ACCOUNT, OTHER] = ["100000000000000001", "100000000000000002"];

  it("keeps every boost, withdrawn or kept, and makes the kept boosts unique by account and original", async () => {
    expect(at).toBeGreaterThan(-1);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					('${ACCOUNT}', 'https://remote.test/users/a', 'a', 'remote.test'),
					('${OTHER}', 'https://remote.test/users/b', 'b', 'remote.test')`,
      );
      const status = (id: string, reblog: string | null, account = ACCOUNT, withdrawn = 0) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at, withdrawn)
					VALUES (?1, 'https://remote.test/s/' || ?1, ?2, ?3, 'public', '', '2026-10-12T00:00:00.000Z', ?4)`,
          id,
          account,
          reblog,
          withdrawn,
        );
      status("200000000000000001", null);
      status("200000000000000002", null);
      // A withdrawn boost and a kept one of different originals, and another account's boost.
      status("300000000000000001", "200000000000000001", OTHER, 1);
      status("300000000000000002", "200000000000000002", OTHER);
      status("300000000000000003", "200000000000000001");
      // Before: one boost per account and original, withdrawn or not.
      expect(() => status("300000000000000004", "200000000000000001", OTHER)).toThrow(/UNIQUE/);
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(
        sql.exec("SELECT id, withdrawn FROM statuses WHERE reblog_of_id IS NOT NULL ORDER BY id").toArray(),
      ).toEqual([
        { id: "300000000000000001", withdrawn: 1 },
        { id: "300000000000000002", withdrawn: 0 },
        { id: "300000000000000003", withdrawn: 0 },
      ]);
      const shape = (name: string) => ({
        unique: sql
          .exec<{ unique: number }>("SELECT \"unique\" FROM pragma_index_list('statuses') WHERE name = ?", name)
          .one().unique,
        columns: sql
          .exec<{ name: string }>("SELECT name FROM pragma_index_info(?) ORDER BY seqno", name)
          .toArray()
          .map((c) => c.name),
        where: /WHERE (.*)$/s.exec(
          sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", name).one().sql,
        )?.[1],
      });
      expect(shape("statuses_reblog")).toEqual({
        unique: 0,
        columns: ["reblog_of_id", "account_id"],
        where: "reblog_of_id IS NOT NULL",
      });
      expect(shape("statuses_account_reblogs_kept")).toEqual({
        unique: 1,
        columns: ["account_id", "reblog_of_id"],
        where: "reblog_of_id IS NOT NULL AND withdrawn = 0",
      });
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'statuses_account_reblogs'").toArray()).toEqual([]);
      // After: a new boost while the withdrawn one is kept; a second kept one is refused.
      status("300000000000000004", "200000000000000001", OTHER);
      expect(() => status("300000000000000005", "200000000000000001", OTHER)).toThrow(/UNIQUE/);
      expect(() => status("300000000000000006", "200000000000000001", OTHER, 1)).not.toThrow();
    });
  });
});

describe("0076_field_link_checks", () => {
  const NAME = "0076_field_link_checks";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const REFUSED = /local_accounts: unverified_links past its stored bound/;

  it("is declared foreignKeys: 'unchanged'", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("reads NULL on the rows a pre-0076 Store holds, then bounds unverified_links on insert and update", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL)",
        LOCAL,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, fields, verified_links)
				VALUES (?1, 'a@example.com', X'00', X'00', 'k', '[{"name":"n","value":"https://a.example/"}]',
					'[["https://a.example/","2026-10-22T00:00:00.000Z"]]')`,
        LOCAL,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT unverified_links, verified_links, fields FROM local_accounts").toArray()).toEqual([
        {
          unverified_links: null,
          verified_links: '[["https://a.example/","2026-10-22T00:00:00.000Z"]]',
          fields: '[{"name":"n","value":"https://a.example/"}]',
        },
      ]);
      const set = (value: SqlStorageValue) =>
        sql.exec("UPDATE local_accounts SET unverified_links = ? WHERE account_id = ?", value, LOCAL);
      let n = 2;
      const insert = (value: SqlStorageValue) => {
        const id = `1${String(n++).padStart(17, "0")}`;
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?1, 'u' || ?1, NULL)",
          id,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey, unverified_links)
					VALUES (?1, ?1 || '@example.com', X'00', X'00', 'k', ?2)`,
          id,
          value,
        );
      };
      const max = (c: string) => `https://${c.repeat(255 - "https://".length)}`;
      // In order: the storage class, the bytes, NUL, the structure, the values, the values once each.
      const refused: [string, SqlStorageValue][] = [
        ["a BLOB", blob(JSON.stringify(["https://a/"]))],
        ["an integer", 7],
        [
          `${UNVERIFIED_LINKS_BYTES + 1} bytes`,
          `${JSON.stringify(["https://a/"])}${" ".repeat(UNVERIFIED_LINKS_BYTES)}`,
        ],
        ["a raw NUL after a valid value", `${JSON.stringify(["https://a/"])}\u0000junk`],
        ["not JSON", '["https://a/",'],
        ["an object", JSON.stringify({ a: "https://a/" })],
        ["an empty array", "[]"],
        ["five elements", JSON.stringify(Array.from({ length: 5 }, (_, i) => `https://a${i}/`))],
        ["a number element", JSON.stringify([1])],
        ["an array element", JSON.stringify([["https://a/"]])],
        ["an empty value", JSON.stringify([""])],
        ["a 256-byte value", JSON.stringify([`${max("a")}a`])],
        ["a decoded NUL", '["https://a/\\u0000b"]'],
        ["an escaped non-ASCII value", '["https://a/\\u00e9"]'],
        ["a non-ASCII value", JSON.stringify(["https://\u00e9/"])],
        ["a space", JSON.stringify(["https://a/ b"])],
        ["a duplicate value", JSON.stringify(["https://a/", "https://a/"])],
        ["a duplicate value once decoded", '["https://a/","https:\\/\\/a\\u002f"]'],
      ];
      for (const [name, value] of refused) {
        expect(() => set(value), name).toThrow(REFUSED);
        expect(() => insert(value), name).toThrow(REFUSED);
      }
      // The widest values the writer can store escape every character but the scheme's to two bytes: four of them
      // stay within the derived worst (every character escaped), well within the bound.
      const widest = JSON.stringify(Array.from({ length: 4 }, (_, i) => max('"').slice(0, -1) + String(i)));
      expect(new TextEncoder().encode(widest).length).toBe(2017);
      expect(4 * (2 + 2 * 255) + 5).toBe(2053);
      // The derived worst: four values of 255 characters that each escape to two bytes.
      const derived = JSON.stringify(Array.from({ length: 4 }, (_, i) => "\\".repeat(255 - i) + '"'.repeat(i)));
      expect(new TextEncoder().encode(derived).length).toBe(2053);
      for (const accepted of [
        JSON.stringify(["https://a/"]),
        widest,
        derived,
        // Non-canonical JSON within the bound: whitespace, and an escape that decodes to printable ASCII.
        ' [ "https://a/" , "https://b/" ] ',
        '["https:\\/\\/a\\u002f"]',
        `[${Array.from({ length: 4 }, (_, i) => `"https://${"\\u0061".repeat(150)}${i}"`).join(",")}]`,
        null,
      ]) {
        set(accepted);
        expect(sql.exec("SELECT unverified_links FROM local_accounts WHERE account_id = ?", LOCAL).one()).toEqual({
          unverified_links: accepted,
        });
        insert(accepted);
      }
      expect(sql.exec("SELECT count(*) AS n FROM local_accounts").one().n).toBe(8);
    });
  });
});

describe("0077_remote_media", () => {
  const NAME = "0077_remote_media";
  const at = NAMES.indexOf(NAME);
  const SLOT_REFUSED = /remote_media: a value past its stored bound/;
  const OBJECT_REFUSED = /remote_media_objects: a value past its stored bound/;
  const USAGE_REFUSED = /remote_media_usage: a value past its stored bound/;
  const OWNER = "100000000000000001";
  const TOKEN = "a".repeat(43);
  const URL = "https://files.example/a.png";
  const label = (value: unknown) =>
    JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v))?.slice(0, 100);

  it("verifies the whole Store's foreign keys, and keeps each GLOB pattern within 50 bytes", () => {
    expect(NAMES[at - 1]).toBe("0076_field_link_checks");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    for (const [, pattern] of (MIGRATIONS[at]?.sql ?? "").matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("creates the empty tables and the usage row, and bounds every column of each", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(sql.exec("SELECT * FROM remote_media_usage").toArray()).toEqual([
        { id: 1, bytes: 0, doomed: 0, pending: 0 },
      ]);
      const insert = (table: string, row: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
        sql.exec(`DELETE FROM ${table}`);
      };
      const counters = (base: Record<string, SqlStorageValue>, column: string, max: number, nullable: boolean) =>
        [-1, max + 1, 1.5, "x", blob("1"), ...(nullable ? [] : [null])].map((v) => ({ ...base, [column]: v }));

      // remote_media: each column's refusals in order, then the invariants, then what it accepts.
      const pending = {
        id: 1,
        kind: "avatar",
        owner_id: OWNER,
        account_id: OWNER,
        url: URL,
        host: "files.example",
        category: "image",
        lane: 0,
        generation: 0,
        due_at: 1,
        enqueued_at: 1,
      };
      const stored = { ...pending, due_at: null, token: TOKEN, ext: "png", still_ext: "gif", stored_at: 1 };
      const emoji = { ...pending, kind: "emoji", owner_id: null, account_id: null, domain: "remote.example" };
      const refusedSlots: Record<string, SqlStorageValue>[] = [
        ...["card", "Avatar", blob("avatar"), null].map((v) => ({ ...pending, kind: v })),
        ...[OWNER.slice(1), `${OWNER}\u0000`, blob(OWNER), 1].map((v) => ({ ...pending, owner_id: v, account_id: v })),
        ...["Remote.example", "remote", `${"a".repeat(254)}.example`, blob("remote.example")].map((v) => ({
          ...emoji,
          domain: v,
        })),
        ...[
          "http://files.example/a",
          `https://f.example/${"a".repeat(2048)}`,
          `${URL}\u0000`,
          `${URL} `,
          `${URL}é`,
          `${URL}"`,
          blob(URL),
          null,
        ].map((v) => ({ ...pending, url: v })),
        ...["Files.example", "files", blob("files.example"), null].map((v) => ({ ...pending, host: v })),
        ...["picture", null].map((v) => ({ ...pending, category: v })),
        ...counters(pending, "lane", 1, false),
        ...counters(pending, "generation", Number.MAX_SAFE_INTEGER, false),
        ...counters(pending, "due_at", Number.MAX_SAFE_INTEGER, true),
        ...counters(pending, "enqueued_at", Number.MAX_SAFE_INTEGER, false),
        ...counters(pending, "claim", Number.MAX_SAFE_INTEGER, false),
        ...counters(pending, "attempts", 4, false),
        ...["a".repeat(31), "a".repeat(65), `${"a".repeat(40)}=`, blob(TOKEN)].map((v) => ({ ...stored, token: v })),
        ...["svg", "html", "ogg", "PNG", blob("png")].map((v) => ({ ...stored, ext: v })),
        ...["svg", blob("gif")].map((v) => ({ ...stored, still_ext: v })),
        ...counters(stored, "stored_at", Number.MAX_SAFE_INTEGER, false),
        ...counters({ ...pending, due_at: null }, "failed_at", Number.MAX_SAFE_INTEGER, true),
        ...counters(pending, "seen_at", Number.MAX_SAFE_INTEGER, true),
        // The invariants.
        { ...pending, owner_id: null },
        { ...pending, account_id: null },
        { ...pending, domain: "remote.example" },
        { ...emoji, owner_id: OWNER },
        { ...emoji, domain: null },
        { ...stored, ext: null },
        { ...stored, stored_at: null },
        { ...stored, due_at: 1 },
        { ...stored, failed_at: 1 },
        { ...pending, still_ext: "png" },
        { ...pending, failed_at: 1 },
      ];
      for (const value of refusedSlots) {
        expect(() => insert("remote_media", value), label(value)).toThrow(SLOT_REFUSED);
      }
      for (const accepted of [
        pending,
        stored,
        { ...stored, still_ext: null, token: "a".repeat(64) },
        emoji,
        { ...pending, due_at: null, failed_at: 1, attempts: 4, claim: Number.MAX_SAFE_INTEGER },
        {
          ...pending,
          kind: "attachment",
          lane: 1,
          category: "video",
          url: `https://f.example/${"a".repeat(2048 - 18)}`,
        },
      ]) {
        expect(() => insert("remote_media", accepted), label(accepted)).not.toThrow();
      }
      // One slot per owner and kind, one emoji slot per domain and URL.
      sql.exec(
        "INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1)",
        "avatar",
        OWNER,
        OWNER,
        URL,
        "files.example",
        "image",
      );
      expect(() =>
        sql.exec(
          "INSERT INTO remote_media (kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1)",
          "avatar",
          OWNER,
          OWNER,
          URL,
          "files.example",
          "image",
        ),
      ).toThrow(/UNIQUE/);
      sql.exec("DELETE FROM remote_media");

      // remote_media_objects.
      const reserved = { token: TOKEN, slot_id: 1, state: "reserved", charge: 10, kind: "avatar", claimed_at: 1 };
      const storedObject = {
        ...reserved,
        state: "stored",
        content_type: "image/png",
        still_type: "image/gif",
        hosts: '["files.example","cdn.example"]',
        stored_at: 1,
      };
      const doomed = { ...reserved, state: "doomed", slot_id: null, due_at: 1 };
      const refusedObjects: Record<string, SqlStorageValue>[] = [
        ...["a".repeat(31), blob(TOKEN), `${"a".repeat(40)}\u0000`].map((v) => ({ ...reserved, token: v })),
        ...[0, 1.5, "x"].map((v) => ({ ...reserved, slot_id: v })),
        ...["gone", null].map((v) => ({ ...reserved, state: v })),
        ...counters(reserved, "charge", Number.MAX_SAFE_INTEGER, false),
        ...["card", null].map((v) => ({ ...reserved, kind: v })),
        ...["image/svg+xml", "text/html", "audio/ogg", blob("image/png")].map((v) => ({
          ...storedObject,
          content_type: v,
        })),
        ...["image/svg+xml"].map((v) => ({ ...storedObject, still_type: v })),
        ...[
          "[]",
          '["files.example"',
          '"files.example"',
          '["Files.example"]',
          '["files"]',
          "[1]",
          JSON.stringify(Array.from({ length: REMOTE_MEDIA_HOSTS + 1 }, (_, i) => `h${i}.example`)),
          '["files.example\u0000"]',
          blob('["files.example"]'),
        ].map((v) => ({ ...storedObject, hosts: v })),
        ...counters(reserved, "claimed_at", Number.MAX_SAFE_INTEGER, false),
        ...counters(storedObject, "stored_at", Number.MAX_SAFE_INTEGER, false),
        ...counters(doomed, "due_at", Number.MAX_SAFE_INTEGER, false),
        ...counters(reserved, "delete_attempts", 64, false),
        // The invariants.
        { ...reserved, due_at: 1 },
        { ...doomed, slot_id: 1 },
        { ...doomed, due_at: null },
        { ...storedObject, content_type: null, still_type: null },
        { ...storedObject, stored_at: null },
        { ...reserved, content_type: "image/png" },
        { ...reserved, stored_at: 1 },
      ];
      for (const value of refusedObjects) {
        expect(() => insert("remote_media_objects", value), label(value)).toThrow(OBJECT_REFUSED);
      }
      for (const accepted of [
        reserved,
        storedObject,
        {
          ...storedObject,
          still_type: null,
          hosts: JSON.stringify(["a.example", "b.example", "c.example", "d.example"]),
        },
        doomed,
        { ...doomed, content_type: "video/mp4", stored_at: 1, delete_attempts: 64 },
      ]) {
        expect(() => insert("remote_media_objects", accepted), label(accepted)).not.toThrow();
      }
      sql.exec(
        "INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, claimed_at) VALUES (?, 1, 'reserved', 1, 'avatar', 1)",
        TOKEN,
      );
      expect(() =>
        sql.exec(
          "INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, claimed_at) VALUES (?, 1, 'reserved', 1, 'avatar', 1)",
          "b".repeat(43),
        ),
      ).toThrow(/UNIQUE/);
      sql.exec("DELETE FROM remote_media_objects");

      // remote_media_usage: one row, its sums in range, the doomed bytes within the bytes.
      for (const change of [
        "id = 2",
        "bytes = -1",
        "bytes = 1.5",
        "pending = 'x'",
        "doomed = 1",
        `bytes = ${Number.MAX_SAFE_INTEGER + 1}`,
      ]) {
        expect(() => sql.exec(`UPDATE remote_media_usage SET ${change}`), change).toThrow(USAGE_REFUSED);
      }
      sql.exec("UPDATE remote_media_usage SET bytes = 5, doomed = 5, pending = 3");
      expect(() => sql.exec("INSERT INTO remote_media_usage (id, bytes, doomed, pending) VALUES (2, 0, 0, 0)")).toThrow(
        USAGE_REFUSED,
      );
    });
  });
});

describe("0079_filter_text_units", () => {
  const NAME = "0079_filter_text_units";
  const at = NAMES.indexOf(NAME);
  const LOCAL = "100000000000000001";
  const OWN = "200000000000000001";
  const REFUSED = /statuses: filter_text_units past its stored bound/;

  it("is declared foreignKeys: 'unchanged'", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(FILTER_TEXT_UNITS_MAX).toBe(10_000);
  });

  it("reads NULL on the rows a pre-0079 Store holds, bounds the column, and clears a measure a text change leaves", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL)",
        LOCAL,
      );
      const insertRow = (id: string, extra = "", value: SqlStorageValue[] = []) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, source_text, published_at${extra})
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, 'public', '<p>a</p>', 'a', '2026-10-22T00:00:00.000Z'
						${value.length > 0 ? ", ?3" : ""})`,
          id,
          LOCAL,
          ...value,
        );
      insertRow(OWN);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const units = (id = OWN) => sql.exec("SELECT filter_text_units AS u FROM statuses WHERE id = ?", id).one().u;
      expect(units()).toBeNull();
      const set = (value: SqlStorageValue) =>
        sql.exec("UPDATE statuses SET filter_text_units = ? WHERE id = ?", value, OWN);
      let n = 2;
      const insert = (value: SqlStorageValue) =>
        insertRow(`2${String(n++).padStart(17, "0")}`, ", filter_text_units", [value]);
      // Each probed alone: past the range on either side, a REAL that INTEGER affinity keeps as one, and a BLOB.
      const refused: [string, SqlStorageValue][] = [
        ["-1", -1],
        ["10001", FILTER_TEXT_UNITS_MAX + 1],
        ["1.5", 1.5],
        ["a BLOB", blob("7")],
        ["text that is not a number", "seven"],
      ];
      for (const [name, value] of refused) {
        expect(() => set(value), name).toThrow(REFUSED);
        expect(() => insert(value), name).toThrow(REFUSED);
      }
      expect(units()).toBeNull();
      // NULL, both ends, and numeric text, which INTEGER affinity stores as the integer.
      for (const [value, stored] of [
        [0, 0],
        [FILTER_TEXT_UNITS_MAX, FILTER_TEXT_UNITS_MAX],
        ["7", 7],
        [null, null],
      ] as const) {
        set(value);
        expect(
          sql
            .exec("SELECT filter_text_units AS u, typeof(filter_text_units) AS t FROM statuses WHERE id = ?", OWN)
            .one(),
        ).toEqual({
          u: stored,
          t: stored === null ? "null" : "integer",
        });
        insert(value);
      }
      // statuses_filter_text_stale: a change of each text column clears a measure; a change of another column, or a
      // writer clearing it in its own SET, leaves the column as that write left it.
      for (const column of ["content", "spoiler_text", "source_text"]) {
        set(7);
        sql.exec(`UPDATE statuses SET ${column} = 'b' WHERE id = ?`, OWN);
        expect(units(), column).toBeNull();
      }
      set(7);
      sql.exec("UPDATE statuses SET sensitive = 1, language = ? WHERE id = ?", "en", OWN);
      expect(units()).toBe(7);
      sql.exec("UPDATE statuses SET content = 'c', filter_text_units = NULL WHERE id = ?", OWN);
      expect(units()).toBeNull();
    });
  });
});

describe("0080_inbound_job_attempts", () => {
  const NAME = "0080_inbound_job_attempts";
  const at = NAMES.indexOf(NAME);

  it("holds jobAttemptColumnsSql's and jobAttemptIndexesSql's output after its header, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0079_filter_text_units");
    expectGenerated(at, jobAttemptColumnsSql("inbound_jobs") + jobAttemptIndexesSql(INBOUND_JOBS));
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("leaves every stored job fresh, pending and done alike", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO inbound_jobs (kind, key, actor_uri, cursor, done_at, expires_at, created_at)
				VALUES ('purge', 'https://a.example/u', 'https://a.example/u', NULL, NULL, NULL, 1),
					('delete', '600000000000000001', 'https://a.example/u', '600000000000000002', 5, 10, 2)`,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT kind, cursor, attempts, due_at FROM inbound_jobs ORDER BY created_at").toArray()).toEqual(
        [
          { kind: "purge", cursor: null, attempts: 0, due_at: null },
          { kind: "delete", cursor: "600000000000000002", attempts: 0, due_at: null },
        ],
      );
      const indexes = sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'inbound_jobs' ORDER BY name")
        .toArray()
        .map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining(["inbound_jobs_failing", "inbound_jobs_fresh", "inbound_jobs_pending"]),
      );
    });
  });
});

describe("0081_account_invitations", () => {
  const NAME = "0081_account_invitations";
  const at = NAMES.indexOf(NAME);
  const T = "2026-10-27T00:00:00.000Z";
  const REFUSED = /CHECK constraint failed: account_invitation_/;

  it("is not declared foreignKeys: 'unchanged'", () => {
    expect(at).toBeGreaterThan(-1);
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect([INVITATION_EMAIL_BYTES, LOCAL_USERNAME_BYTES, MAX_ACCOUNT_INVITATIONS]).toEqual([254, 30, 10]);
    // workerd refuses a LIKE or GLOB pattern over 50 bytes.
    for (const [, pattern] of (MIGRATIONS[at]?.sql ?? "").matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("bounds each column by its storage class, bytes, NUL and controls, then form, and admits the writer", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const insert = (email: SqlStorageValue, username: SqlStorageValue = "bob", created: SqlStorageValue = T) =>
        sql.exec(
          "INSERT INTO account_invitations (email, username, created_at) VALUES (?, ?, ?)",
          email,
          username,
          created,
        );
      const at254 = `${"a".repeat(INVITATION_EMAIL_BYTES - "@example.com".length)}@example.com`;
      for (const [label, email] of [
        ["a BLOB", blob("bob@example.com")],
        ["an integer", 7],
        ["two bytes", "@b"],
        [`${INVITATION_EMAIL_BYTES + 1} bytes`, `a${at254}`],
        ["a NUL", "bob\u0000@example.com"],
        ["a raw NUL past the text", blob("bob@example.com\u0000")],
        ["a tab", "bob\t@example.com"],
        ["a space", "bo b@example.com"],
        ["DEL", "bob\u007f@example.com"],
        ["no @", "bob.example.com"],
        ["@ first", "@example.com"],
        ["@ last", "bob@"],
        ["two @", "bob@a@example.com"],
      ] as const) {
        expect(() => insert(email), label).toThrow(REFUSED);
      }
      for (const [label, username] of [
        ["a BLOB", blob("bob")],
        ["empty", ""],
        [`${LOCAL_USERNAME_BYTES + 1} bytes`, "a".repeat(LOCAL_USERNAME_BYTES + 1)],
        ["a NUL", "bo\u0000b"],
        ["a hyphen", "bo-b"],
        ["not ASCII", "bób"],
      ] as const) {
        expect(() => insert("bob@example.com", username), label).toThrow(REFUSED);
      }
      // Text of malformed UTF-8, as only an import stores it.
      expect(() =>
        sql.exec(
          "INSERT INTO account_invitations (email, username, created_at) VALUES ('bob@example.com', CAST(x'6280' AS TEXT), ?)",
          T,
        ),
      ).toThrow(REFUSED);
      for (const created of ["2026-10-27T24:00:00.000Z", "2026-10-27 00:00:00", 0]) {
        expect(() => insert("bob@example.com", "bob", created), String(created)).toThrow(REFUSED);
      }
      expect(sql.exec("SELECT count(*) AS n FROM account_invitations").one().n).toBe(0);
      // Every email the writer stores passes the CHECK: at the bound, astral, and the controls past ASCII it refuses.
      for (const [i, raw] of [at254, "\u{1F600}@x.example", " Bob@Example.com "].entries()) {
        const email = storedInvitationEmail(raw);
        expect(email, raw).not.toBeNull();
        insert(email, `u${i}`);
      }
      expect(storedInvitationEmail("bob\u0085@example.com")).toBeNull();
      // The email and the username are unique by lower(), ASCII case only: a Kelvin sign is another email.
      expect(() => insert("bob@EXAMPLE.com", "carol")).toThrow(/UNIQUE constraint failed/);
      insert("\u212Aim@example.com", "u3");
      insert("kim@example.com", "kim");
      expect(() => insert("carol@example.com", "U0")).toThrow(/UNIQUE constraint failed/);
      // Updates are refused; the cap holds at the 11th row.
      expect(() => sql.exec("UPDATE account_invitations SET username = 'x' WHERE username = 'u0'")).toThrow(
        /an invitation is added or removed, never changed/,
      );
      for (let i = 5; i < MAX_ACCOUNT_INVITATIONS; i++) {
        insert(`u${i}@example.com`, `u${i}`);
      }
      expect(() => insert("over@example.com", "over")).toThrow(/account_invitations: more than 10/);
      expect(sql.exec("SELECT count(*) AS n FROM account_invitations").one().n).toBe(MAX_ACCOUNT_INVITATIONS);
    });
  });
});

describe("0084_family_job_attempts", () => {
  const NAME = "0084_family_job_attempts";
  const at = NAMES.indexOf(NAME);
  // Every job table but inbound_jobs (0080), handshake_replays (0088), reject_replays (0092) and collection_jobs
  // (0108), in JOB_TABLES order.
  const TABLES = JOB_TABLES.filter(
    (t) => t !== INBOUND_JOBS && t !== HANDSHAKE_REPLAYS && t !== REJECT_REPLAYS && t !== COLLECTION_JOBS,
  );

  it("holds jobAttemptColumnsSql's and jobAttemptIndexesSql's output for each other job table, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0083_kept_boosts");
    expect(TABLES.map((t) => t.table)).toEqual([
      "quote_revocations",
      "domain_block_cleanups",
      "notification_request_jobs",
      "notification_clears",
      "notification_dismissals",
      "moderation_jobs",
      "remote_moderation_jobs",
    ]);
    // The generator's output after the header, then the normalization of the legacy values (below): its updates, and
    // the deletion of the request jobs that had nothing left to read.
    const sql = MIGRATIONS[at]?.sql ?? "";
    const body = sql.slice(sql.indexOf("\n\n") + 2);
    const generated = TABLES.map((t) => jobAttemptColumnsSql(t.table) + jobAttemptIndexesSql(t)).join("");
    expect(body.startsWith(generated)).toBe(true);
    expect(
      body
        .slice(generated.length)
        .split(";")
        .filter((s) => s.trim() !== "")
        .every((s) => /^\s*(?:UPDATE|DELETE FROM) /.test(s)),
    ).toBe(true);
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("leaves every stored job fresh, and keeps the rest of each row", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const [local, remote] = ["100000000000000001", "100000000000000002"];
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?, 'https://kopje.test/ap/users/alice', 'alice', NULL), (?, 'https://remote.test/users/bob', 'bob', 'remote.test')`,
        local,
        remote,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        local,
      );
      sql.exec(
        `INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending)
				VALUES ('https://remote.test/s/1', 'https://remote.test/users/bob', 5, 1),
					('https://remote.test/s/2', 'https://remote.test/users/bob', 6, 0)`,
      );
      sql.exec("INSERT INTO domain_blocks (id, account_id, domain) VALUES (7, ?, 'remote.test')", local);
      sql.exec("INSERT INTO domain_block_cleanups (domain_block_id, bound, cursor, created_at) VALUES (7, 9, 3, 1)");
      sql.exec(
        "INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor) VALUES (?, ?, 'accept', 11)",
        local,
        remote,
      );
      sql.exec("INSERT INTO notification_clears (account_id, max_id) VALUES (?, 12)", local);
      sql.exec("INSERT INTO notification_dismissals (account_id, group_key, max_id) VALUES (?, 'g', 13)", local);
      sql.exec(
        "INSERT INTO moderation_jobs (kind, account_id, generation, phase, state) VALUES ('tokens', ?, 1, 'tokens', '{\"cursor\":\"t\"}')",
        local,
      );
      sql.exec(
        `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase, cursor)
				VALUES ('account', ?, 'account', 14, 'follows', 'c')`,
        remote,
      );
      const rest = [
        "SELECT authorization, pending FROM quote_revocations ORDER BY authorization",
        "SELECT domain_block_id, bound, cursor FROM domain_block_cleanups",
        "SELECT kind, cursor FROM notification_request_jobs",
        "SELECT max_id FROM notification_clears",
        "SELECT group_key, max_id FROM notification_dismissals",
        "SELECT kind, phase, state FROM moderation_jobs",
        "SELECT phase, cursor, follow_bound FROM remote_moderation_jobs",
      ];
      const before = rest.map((query) => sql.exec(query).toArray());
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // The request job's exclusive cursor becomes inclusive (below); nothing else changes.
      before[2] = [{ kind: "accept", cursor: 10 }];
      expect(rest.map((query) => sql.exec(query).toArray())).toEqual(before);
      for (const t of TABLES) {
        expect(sql.exec(`SELECT DISTINCT attempts, due_at FROM ${t.table}`).toArray(), t.table).toEqual([
          { attempts: 0, due_at: null },
        ]);
        const indexes = sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", t.table)
          .toArray()
          .map((row) => row.name);
        expect(indexes, t.table).toEqual(expect.arrayContaining([`${t.table}_failing`, `${t.table}_fresh`]));
      }
    });
  });

  it("makes the values earlier builds stored through JavaScript numbers what they meant, and the jobs resume there", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      const one = (query: string, ...params: SqlStorageValue[]) => sql.exec(query, ...params).toArray()[0];
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const INT64_MAX = "9223372036854775807";
      const [alice, bob] = ["100000000000000001", "100000000000000002"];
      for (const [id, name] of [
        [alice, "alice"],
        [bob, "bob"],
      ]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/' || ?2, ?2, NULL)",
          id,
          name,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
					VALUES (?, ?2 || '@example.com', X'00', X'00', 'k')`,
          id,
          name,
        );
      }
      const remote = (n: number, name: string) => {
        const id = `20000000000000000${n}`;
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain, inbox_url)
					VALUES (?, 'https://r.example/users/' || ?2, ?2, 'r.example', 'https://r.example/inbox/' || ?2)`,
          id,
          name,
        );
        return id;
      };
      const [s1, s2, f, g, r] = [remote(1, "s1"), remote(2, "s2"), remote(3, "f"), remote(4, "g"), remote(5, "r")];
      const notification = (id: string, from: string) =>
        sql.exec(
          `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
					VALUES (CAST(? AS INTEGER), ?, 'follow' || ?1, ?, 1)`,
          id,
          alice,
          from,
        );
      const follow = (id: string, from: string, to: string) =>
        sql.exec(
          "INSERT INTO follows (id, account_id, target_account_id, state) VALUES (CAST(? AS INTEGER), ?, ?, 'accepted')",
          id,
          from,
          to,
        );
      // Request jobs: s1's at INT64_MAX with the REAL successor an older build computed; s2's exclusive cursor 101 over
      // 100 (and not 101).
      notification(INT64_MAX, s1);
      notification("100", s2);
      notification("101", s2);
      sql.exec(
        `INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor)
				VALUES (?1, ?2, 'dismiss', CAST(?4 AS INTEGER) + 1), (?1, ?3, 'dismiss', 101)`,
        alice,
        s1,
        s2,
        INT64_MAX,
      );
      // Local reach jobs in their followers phase: alice's with a REAL bound (INT64_MAX rounded to 2^63) and her
      // follower f at 2^62 + 1; bob's with the cursor 4611686018427389000 an older build wrote (its Number() read
      // 4611686018427388928) and his follower g at 4611686018427388929.
      follow("4611686018427387905", f, alice);
      follow("4611686018427388929", g, bob);
      sql.exec(
        `INSERT INTO moderation_jobs (kind, account_id, generation, follow_bound, cutoff, phase, state)
				VALUES ('reach', ?1, 0, CAST(?3 AS INTEGER) + 1, '2026-01-01T00:00:00.000Z', 'followers', '{}'),
					('reach', ?2, 0, CAST('4611686018427392000' AS INTEGER), '2026-01-01T00:00:00.000Z', 'followers',
						'{"cursor":4611686018427389000}')`,
        alice,
        bob,
        INT64_MAX,
      );
      // A remote account job severing r's local followers from 'accepted 4611686018427389000'; alice's follow of r at
      // 4611686018427388930. A domain job's side in the same shape.
      follow("4611686018427388930", alice, r);
      sql.exec(
        "UPDATE accounts SET suspended_at = '2026-01-01T00:00:00.000Z', suspension_source = 'account' WHERE id = ?",
        r,
      );
      sql.exec(
        `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase, cursor)
				VALUES ('account', ?1, 'account', CAST('4611686018427392000' AS INTEGER), 'in', 'accepted 4611686018427389000'),
					('domain', '', 'domain', 0, 'mark', '{"after":"","severing":"x","side":{"dir":"in","cursor":"accepted 4611686018427389000"}}')`,
        r,
      );
      expect(one("SELECT typeof(cursor) AS t FROM notification_request_jobs WHERE from_account_id = ?", s1)).toEqual({
        t: "real",
      });
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql
          .exec(
            "SELECT from_account_id, CAST(cursor AS TEXT) AS c, typeof(cursor) AS t FROM notification_request_jobs ORDER BY id",
          )
          .toArray(),
      ).toEqual([
        { from_account_id: s1, c: INT64_MAX, t: "integer" },
        { from_account_id: s2, c: "100", t: "integer" },
      ]);
      expect(
        sql
          .exec(
            "SELECT account_id, CAST(follow_bound AS TEXT) AS b, typeof(follow_bound) AS t, state FROM moderation_jobs ORDER BY id",
          )
          .toArray(),
      ).toEqual([
        { account_id: alice, b: INT64_MAX, t: "integer", state: "{}" },
        { account_id: bob, b: "4611686018427392000", t: "integer", state: '{"cursor":"4611686018427388928"}' },
      ]);
      expect(sql.exec("SELECT kind, cursor FROM remote_moderation_jobs ORDER BY id").toArray()).toEqual([
        { kind: "account", cursor: "accepted 4611686018427388928" },
        {
          kind: "domain",
          cursor: '{"after":"","severing":"x","side":{"dir":"in","cursor":"accepted 4611686018427388928"}}',
        },
      ]);
      // The jobs resume where those builds would have: each handles the follow or the notification it must.
      sql.exec("DELETE FROM remote_moderation_jobs WHERE kind = 'domain'");
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      const savepoint = (fn: () => unknown) => state.storage.transactionSync(fn);
      state.storage.transactionSync(() => runNotificationRequestJobs.run(sql, { now: NOW }, savepoint as never));
      expect(sql.exec("SELECT CAST(id AS TEXT) AS id FROM notifications ORDER BY id").toArray()).toEqual([
        { id: "101" },
      ]);
      state.storage.transactionSync(() => runModerationJobs.run(sql, { now: NOW }, savepoint as never));
      expect(sql.exec("SELECT inbox FROM moderation_reach ORDER BY inbox").toArray()).toEqual([
        { inbox: "https://r.example/inbox/f" },
        { inbox: "https://r.example/inbox/g" },
      ]);
      expect(
        sql.exec("SELECT 1 FROM follows WHERE account_id = ? AND target_account_id = ?", alice, r).toArray(),
      ).toEqual([]);
    });
  });

  it("ends a request job whose legacy cursor left nothing to read, so an unmute brings back none of what it passed", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const [alice, muted, other] = ["100000000000000001", "200000000000000001", "200000000000000002"];
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      for (const [id, name] of [
        [muted, "m"],
        [other, "o"],
      ]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://r.example/users/' || ?2, ?2, 'r.example')",
          id,
          name,
        );
      }
      // An accept job an older build ran to its last full window: its exclusive cursor INT64_MIN reads nothing more.
      // The notification at INT64_MIN it passed stayed filtered (its sender muted then). A dismiss job's REAL cursor
      // below INT64_MIN reads nothing either.
      sql.exec("INSERT INTO mutes (account_id, target_account_id, hide_notifications) VALUES (?, ?, 1)", alice, muted);
      sql.exec(
        `INSERT INTO notifications (id, account_id, type, from_account_id, filtered)
				VALUES (-9223372036854775807 - 1, ?1, 'follow', ?2, 1), (-9223372036854775807, ?1, 'follow', ?3, 1)`,
        alice,
        muted,
        other,
      );
      sql.exec(
        `INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor)
				VALUES (?1, ?2, 'accept', -9223372036854775807 - 1), (?1, ?3, 'dismiss', -1e19)`,
        alice,
        muted,
        other,
      );
      expect(sql.exec("SELECT typeof(cursor) AS t FROM notification_request_jobs ORDER BY id").toArray()).toEqual([
        { t: "integer" },
        { t: "real" },
      ]);
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      // Both jobs ended; after an unmute, a round brings back none of what they passed.
      expect(sql.exec("SELECT 1 FROM notification_request_jobs").toArray()).toEqual([]);
      sql.exec("DELETE FROM mutes");
      const savepoint = (fn: () => unknown) => state.storage.transactionSync(fn);
      state.storage.transactionSync(() => runNotificationRequestJobs.run(sql, { now: NOW }, savepoint as never));
      expect(sql.exec("SELECT from_account_id, filtered FROM notifications ORDER BY id").toArray()).toEqual([
        { from_account_id: muted, filtered: 1 },
        { from_account_id: other, filtered: 1 },
      ]);
    });
  });
});

describe("0085_retraction_staging", () => {
  const NAME = "0085_retraction_staging";
  const at = NAMES.indexOf(NAME);

  // A staging row and a staged target as Kopje writes them, then one column at a time out of its CHECK.
  const HEADER = "INSERT INTO retraction_stagings (id, activity_id, follow_bound, phase) VALUES (1, 7, 0, 'accounts')";
  const REACH = (columns: string, values: string) =>
    `INSERT INTO retraction_reach (staging_id, neutral, key, ${columns}) VALUES (1, ${values})`;

  it.each([
    ["a phase it does not know", "UPDATE retraction_stagings SET phase = 'x'"],
    [
      "a receipt cursor past TARGET_CHUNK_BYTES",
      "UPDATE retraction_stagings SET after_key = replace(hex(zeroblob(524289)), '00', 'x')",
    ],
    ["a negative index", "UPDATE retraction_stagings SET after_index = -1"],
    ["neutral 2", REACH("inbox, inbox_account, accounts", "2, 'k', NULL, NULL, '[]'")],
    ["an inbox on a neutral copy", REACH("inbox, inbox_account, accounts", "1, 'k', 'i', NULL, '[]'")],
    ["a personal copy without its inbox", REACH("inbox, inbox_account, accounts", "0, 'k', NULL, NULL, '[]'")],
    [
      "18 account ids",
      REACH(
        "inbox, inbox_account, accounts",
        `1, 'k', NULL, NULL, '[${Array.from({ length: 18 }, (_, i) => `"${i}"`).join(",")}]'`,
      ),
    ],
    ["accounts that are no array", REACH("inbox, inbox_account, accounts", "1, 'k', NULL, NULL, '{}'")],
    [
      "a key and inbox past TARGET_CHUNK_BYTES together",
      REACH(
        "inbox, inbox_account, accounts",
        "0, replace(hex(zeroblob(300000)), '00', 'k'), replace(hex(zeroblob(300000)), '00', 'i'), '100000000000000001', '[]'",
      ),
    ],
    ["a refused neutral copy", REACH("inbox, inbox_account, refused, accounts", "1, 'k', NULL, NULL, 1, '[]'")],
    [
      "a refused personal copy with an inbox",
      REACH("inbox, inbox_account, refused, accounts", "0, 'k', 'i', '100000000000000001', 1, '[]'"),
    ],
    [
      "a staged target of no staging",
      "INSERT INTO retraction_reach (staging_id, neutral, key, accounts) VALUES (2, 1, 'k', '[]')",
    ],
  ])("refuses %s, after admitting what Kopje writes", async (_name, statement) => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(NAMES[at - 1]).toBe("0084_family_job_attempts");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      sql.exec(HEADER);
      sql.exec(
        REACH(
          "inbox, inbox_account, accounts",
          "0, 'https://r.example/u', '', '100000000000000001', '[\"100000000000000001\"]'",
        ),
      );
      sql.exec(REACH("accounts, unknown", "1, 'https://r.example/inbox', '[]', 1"));
      sql.exec(
        REACH("inbox, inbox_account, refused, accounts", "0, 'https://r.example/v', '', '100000000000000001', 1, '[]'"),
      );
      sql.exec("UPDATE retraction_stagings SET after_key = 'https://r.example/inbox', after_index = 0");
      expect(() => sql.exec(statement)).toThrow(/constraint failed/);
    });
  });

  it("indexes the retractions still staging alone", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      expect(
        state.storage.sql
          .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'outbound_activities_staging'")
          .one().sql,
      ).toMatch(/\(account_id, object_uri, id\)\s+WHERE retracts = 1 AND staged IS NOT NULL$/);
    });
  });

  it("marks a staging ended when its retraction stops staging, and no other", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://kopje.test/ap/users/a', 'a', NULL)",
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
      );
      sql.exec(
        `INSERT INTO outbound_activities (id, account_id, body, object_uri, retracts, staged, created_at)
				VALUES (7, '100000000000000001', '{}', 'o', 1, '1', 0), (8, '100000000000000001', '{}', 'o', 1, '2', 0),
					(9, '100000000000000001', '{}', 'o', 0, '3', 0)`,
      );
      sql.exec(
        `INSERT INTO retraction_stagings (id, activity_id, follow_bound, phase) VALUES (1, 7, 0, 'accounts'),
					(2, 7, 0, 'accounts'), (3, 9, 0, 'accounts')`,
      );
      // 7 names 1; 8 names 2, another intent's; 9 is no retraction.
      sql.exec("UPDATE outbound_activities SET staged = NULL");
      expect(sql.exec("SELECT id, ended FROM retraction_stagings ORDER BY id").toArray()).toEqual([
        { id: 1, ended: 1 },
        { id: 2, ended: 0 },
        { id: 3, ended: 0 },
      ]);
    });
  });
});

describe("0086_authorized_apps", () => {
  const NAME = "0086_authorized_apps";
  const at = NAMES.indexOf(NAME);
  const CLIENT = (id: string) =>
    `INSERT INTO oauth_clients (id, secret, name, redirect_uris) VALUES ('${id}', 's', 'n', 'https://n.example/cb')`;

  it("marks the apps that hold a user's code or token, and no other, declared foreignKeys: 'unchanged'", async () => {
    expect(NAMES[at - 1]).toBe("0085_retraction_staging");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const alice = "100000000000000001";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
        alice,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
        alice,
      );
      for (const id of ["token", "code", "both", "app-token", "none"]) {
        sql.exec(CLIENT(id));
      }
      sql.exec(
        `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, redirect_uri, expires_at) VALUES
					('t', 'access', 'token', ?1, 'read', NULL, NULL),
					('c', 'code', 'code', ?1, 'read', 'https://n.example/cb', '2026-01-01T00:00:00.000Z'),
					('b1', 'access', 'both', NULL, 'read', NULL, NULL), ('b2', 'access', 'both', ?1, 'read', NULL, NULL),
					('a', 'access', 'app-token', NULL, 'read', NULL, NULL)`,
        alice,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT id, authorized FROM oauth_clients ORDER BY id").toArray()).toEqual([
        { id: "app-token", authorized: 0 },
        { id: "both", authorized: 1 },
        { id: "code", authorized: 1 },
        { id: "none", authorized: 0 },
        { id: "token", authorized: 1 },
      ]);
      expect(
        sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'oauth_clients_pending'").one().sql,
      ).toMatch(/\(created_at, id\) WHERE authorized = 0$/);
    });
  });

  it("refuses any mark but the integer 0 or 1, after admitting them", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      sql.exec(CLIENT("x"));
      sql.exec("UPDATE oauth_clients SET authorized = 1");
      // Text and a real that read as an integer are stored as it, by the column's affinity.
      sql.exec("UPDATE oauth_clients SET authorized = '1'");
      sql.exec("UPDATE oauth_clients SET authorized = 0.0");
      expect(sql.exec("SELECT authorized, typeof(authorized) AS t FROM oauth_clients").one()).toEqual({
        authorized: 0,
        t: "integer",
      });
      for (const [name, value] of [
        ["2", "2"],
        ["-1", "-1"],
        ["NULL", "NULL"],
        ["a real", "0.5"],
        ["text", "'yes'"],
        ["a blob", "X'01'"],
      ]) {
        expect(() => sql.exec(`UPDATE oauth_clients SET authorized = ${value}`), name).toThrow(/constraint failed/);
      }
      expect(sql.exec("SELECT authorized FROM oauth_clients").one()).toEqual({ authorized: 0 });
    });
  });
});

describe("0087_tag_key_fixed_points", () => {
  const NAME = "0087_tag_key_fixed_points";
  const at = NAMES.indexOf(NAME);
  const SQL = MIGRATIONS[at]?.sql ?? "";
  const u = (...cps: number[]) => String.fromCodePoint(...cps);
  const [ALICE, BOB, CAROL] = ["100000000000000001", "100000000000000002", "100000000000000003"];
  // 가 spelled as its jamo (the single pass's key of U+1100 U+0301 U+1161) and composed; 각 as L V T and LV T.
  const [J, G, JT, GT, K] = [u(0x1100, 0x1161), u(0xac00), u(0x1100, 0x1161, 0x11a8), u(0xac00, 0x11a8), u(0xac01)];
  // α U+0345 (the single pass's key of α - U+0345) and ᾳ.
  const [A1, A2] = [u(0x3b1, 0x345), u(0x1fb3)];

  function accounts(sql: SqlStorage): void {
    for (const [id, name, domain] of [
      [ALICE, "alice", null],
      [BOB, "bob", null],
      [CAROL, "carol", "remote.test"],
    ] as const) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://' || coalesce(?2, 'kopje.test') || '/u/' || ?3, ?3, ?2)",
        id,
        domain,
        name,
      );
      if (domain === null) {
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ? || '@example.com', X'00', X'00', 'k')",
          id,
          name,
        );
      }
    }
  }

  function status(sql: SqlStorage, n: number, account: string, visibility: string, tags: string[]): string {
    const id = String(200000000000000000n + BigInt(n));
    sql.exec(
      "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, ?, ?)",
      id,
      `https://kopje.test/ap/o/${n}`,
      account,
      visibility,
      `2026-10-01T00:${String(n).padStart(2, "0")}:00.000Z`,
    );
    for (const tag of tags) {
      sql.exec(
        "INSERT INTO status_tags (status_id, name, public) VALUES (?, ?, ?)",
        id,
        tag,
        visibility === "public" ? 1 : 0,
      );
    }
    return id;
  }

  const hexOf = (text: string) =>
    [...new TextEncoder().encode(text)].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");

  it("renames every table's keys to their fixed points and merges what meets, sending nothing", async () => {
    expect(at).toBeGreaterThan(-1);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      accounts(sql);
      const s1 = status(sql, 1, ALICE, "public", [J, G]);
      const s2 = status(sql, 2, ALICE, "unlisted", [J]);
      const s3 = status(sql, 3, ALICE, "private", [G]);
      const s4 = status(sql, 4, BOB, "public", [JT]);
      const s5 = status(sql, 5, BOB, "public", [GT]);
      const s6 = status(sql, 6, ALICE, "public", [A1]);
      const s7 = status(sql, 7, CAROL, "public", [J]);
      // Names the repair leaves: at the input bound (150,000 code points and 300,000 bytes at once) it is repaired;
      // just past the code points (150,001 of 150,005 bytes), just past the bytes (100,001 of 300,003), malformed
      // UTF-8, a NUL, ASCII only, a character no key holds (A), and a BLOB stay as stored.
      const atBound = `${u(0x627).repeat(149_999)}${u(0x653)}`;
      const pastLength = `${"a".repeat(149_999)}${J}`;
      const pastBytes = `${u(0x1100).repeat(100_000)}${u(0x1161)}`;
      expect([[...atBound].length, new TextEncoder().encode(atBound).length]).toEqual([150_000, 300_000]);
      expect([[...pastLength].length, [...pastBytes].length]).toEqual([150_001, 100_001]);
      expect(new TextEncoder().encode(pastBytes).length).toBe(300_003);
      const s8 = status(sql, 8, ALICE, "public", [atBound, pastLength, pastBytes, "abc", `A${J}`]);
      sql.exec(
        `INSERT INTO status_tags (status_id, name, public) VALUES (?1, CAST(x'E18480E185A1FF' AS TEXT), 1),
					(?1, char(0x1100, 0, 0x1161), 1), (?1, x'E18480E185A1', 1)`,
        s8,
      );
      const excluded = sql
        .exec<{ name: string }>(
          "SELECT hex(name) AS name FROM status_tags WHERE status_id = ? AND name <> ?",
          s8,
          atBound,
        )
        .toArray()
        .map((row) => row.name)
        .toSorted();
      expect(excluded).toHaveLength(7);
      // alice followed the jamo spelling first, bob the composed one; alice and bob each 각 in some spelling.
      for (const [account, name] of [
        [ALICE, J],
        [ALICE, G],
        [BOB, G],
        [BOB, J],
        [ALICE, JT],
        [ALICE, GT],
        [BOB, GT],
      ] as const) {
        sql.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, ?)", account, name);
      }
      // Featured: alice the jamo spelling first, bob the composed one first, carol (remote) both; alice ᾳ, which only
      // receives a moved status. The counts are wrong on purpose: the recount sets the local ones.
      const feature = (id: string, account: string, name: string, display: string) =>
        sql.exec(
          `INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count, last_status_at)
					VALUES (?, ?, ?, ?, 9, '2020-01-01T00:00:00.000Z')`,
          `7000000000000000${id}`,
          account,
          name,
          display,
        );
      feature("01", ALICE, J, `${u(0x1100)}${u(0x301)}${u(0x1161)}`);
      feature("02", ALICE, G, G);
      feature("03", BOB, G, G);
      feature("04", BOB, J, J);
      feature("05", ALICE, A2, A2);
      feature("06", CAROL, J, J);
      feature("07", CAROL, G, G);
      // trend_tags at its cap of 250, two spellings with equal peaks; tag_trend_reviews at its cap of 10,000, two
      // spellings decided at the same time, two at different times.
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 247)
				INSERT INTO trend_tags (name, score, max_score, max_score_at)
				SELECT printf('f%04d', i), 1, 1, '2026-10-01T00:00:00.000Z' FROM n`,
      );
      for (const [name, score, max, time] of [
        [J, 2, 5, "2026-10-01T00:00:00.000Z"],
        [G, 3, 5, "2026-10-02T00:00:00.000Z"],
        [JT, 1, 4, "2026-10-03T00:00:00.000Z"],
      ] as const) {
        sql.exec(
          "INSERT INTO trend_tags (name, score, max_score, max_score_at) VALUES (?, ?, ?, ?)",
          name,
          score,
          max,
          time,
        );
      }
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9996)
				INSERT INTO tag_trend_reviews (name, trendable, reviewed_at)
				SELECT printf('r%05d', i), 1, '2026-10-01T00:00:00.000Z' FROM n`,
      );
      for (const [name, trendable, time] of [
        [J, 1, "2026-10-01T00:00:00.000Z"],
        [G, 0, "2026-10-01T00:00:00.000Z"],
        [JT, 0, "2026-10-01T00:00:00.000Z"],
        [GT, 1, "2026-10-02T00:00:00.000Z"],
      ] as const) {
        sql.exec(
          "INSERT INTO tag_trend_reviews (name, trendable, reviewed_at) VALUES (?, ?, ?)",
          name,
          trendable,
          time,
        );
      }
      expect(sql.exec("SELECT count(*) AS n FROM trend_tags").one().n).toBe(MAX_TREND_TAGS);
      expect(sql.exec("SELECT count(*) AS n FROM tag_trend_reviews").one().n).toBe(MAX_TREND_REVIEWS);

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });

      const tagged = sql
        .exec<{ status_id: string; name: string; public: number }>(
          "SELECT status_id, name, public FROM status_tags WHERE status_id <> ? ORDER BY status_id, name",
          s8,
        )
        .toArray();
      expect(tagged).toEqual([
        { status_id: s1, name: G, public: 1 },
        { status_id: s2, name: G, public: 0 },
        { status_id: s3, name: G, public: 0 },
        { status_id: s4, name: K, public: 1 },
        { status_id: s5, name: K, public: 1 },
        { status_id: s6, name: A2, public: 1 },
        { status_id: s7, name: G, public: 1 },
      ]);
      const left = sql
        .exec<{ name: string }>("SELECT hex(name) AS name FROM status_tags WHERE status_id = ?", s8)
        .toArray()
        .map((row) => row.name);
      expect(left.toSorted()).toEqual([...excluded, hexOf(`${u(0x627).repeat(149_998)}${u(0x622)}`)].toSorted());
      expect(sql.exec("SELECT id, account_id, name FROM tag_follows ORDER BY id").toArray()).toEqual([
        { id: 1, account_id: ALICE, name: G },
        { id: 3, account_id: BOB, name: G },
        { id: 5, account_id: ALICE, name: K },
        { id: 7, account_id: BOB, name: K },
      ]);
      expect(
        sql
          .exec(
            "SELECT id, account_id, name, display_name, statuses_count, last_status_at FROM featured_tags ORDER BY id",
          )
          .toArray(),
      ).toEqual([
        // alice's public and unlisted originals with 가, the newest by id s2.
        {
          id: "700000000000000001",
          account_id: ALICE,
          name: G,
          display_name: `${u(0x1100)}${u(0x301)}${u(0x1161)}`,
          statuses_count: 2,
          last_status_at: "2026-10-01T00:02:00.000Z",
        },
        {
          id: "700000000000000003",
          account_id: BOB,
          name: G,
          display_name: G,
          statuses_count: 0,
          last_status_at: null,
        },
        {
          id: "700000000000000005",
          account_id: ALICE,
          name: A2,
          display_name: A2,
          statuses_count: 1,
          last_status_at: "2026-10-01T00:06:00.000Z",
        },
        // A remote account's featured hashtags are counted when read.
        {
          id: "700000000000000006",
          account_id: CAROL,
          name: G,
          display_name: J,
          statuses_count: 9,
          last_status_at: "2020-01-01T00:00:00.000Z",
        },
      ]);
      expect(
        sql
          .exec("SELECT name, score, max_score, max_score_at FROM trend_tags WHERE name NOT GLOB 'f*' ORDER BY name")
          .toArray(),
      ).toEqual([
        { name: G, score: 3, max_score: 5, max_score_at: "2026-10-02T00:00:00.000Z" },
        { name: K, score: 1, max_score: 4, max_score_at: "2026-10-03T00:00:00.000Z" },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM trend_tags").one().n).toBe(MAX_TREND_TAGS - 1);
      expect(
        sql
          .exec("SELECT name, trendable, reviewed_at FROM tag_trend_reviews WHERE name NOT GLOB 'r*' ORDER BY name")
          .toArray(),
      ).toEqual([
        { name: G, trendable: 0, reviewed_at: "2026-10-01T00:00:00.000Z" },
        { name: K, trendable: 1, reviewed_at: "2026-10-02T00:00:00.000Z" },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM outbound_activities").one()).toEqual({ n: 0 });
      expect(
        tableNames(sql).filter((table) => /^tag_(key|nfc|renames|keeps|trend_moves|review|featured)/.test(table)),
      ).toEqual([]);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
    });
  }, 120_000);

  it("names every generated key as normalizeTag names what it was made from, in each table", async () => {
    const tables = deriveTagKeyTables(normalizeOnce);
    const second = seconds(tables);
    const pool: number[] = [0x2d, 0x20, 0x41, 0xc0, 0x130, 0x200d, 0xf39];
    for (let cp = 0; cp < 0x110000; cp++) {
      const composes = tables.pieces.has(cp) || second.has(cp) || tables.rank.has(cp) || (cp >= 0x1100 && cp <= 0x11ff);
      if (tables.eligible[cp] === 1 && composes) {
        pool.push(cp);
      }
    }
    for (const key of tables.pairs.keys()) {
      pool.push(Math.floor(key / 0x110000), key % 0x110000);
    }
    // Jamo, Greek with U+0345, alef and waw with U+0653 to U+0655, two-part Indic vowels, marks with a class and
    // the separators a pass drops, so that many single-pass keys are no fixed point.
    const narrow = [
      [0x1100, 0x1101, 0x1112, 0x1161, 0x1162, 0x1175, 0x11a8, 0x11c2, 0xac00, 0xac01],
      [0x391, 0x3b1, 0x397, 0x3b7, 0x3a9, 0x3c9, 0x1f00, 0x301, 0x313, 0x342, 0x345],
      [
        0x627, 0x648, 0x64a, 0x653, 0x654, 0x655, 0x9c7, 0x9be, 0x9d7, 0xb47, 0xb3e, 0xb56, 0xbc6, 0xbbe, 0x1025,
        0x102e,
      ],
      [0x5b0, 0x5b4, 0x5bc, 0x64b, 0x650, 0xe38, 0xf71, 0xf72, 0xf80, 0x2d, 0x20, 0xf39, 0x200d, 0x41, 0xc0],
    ].flat();
    const raws = [
      ...fc
        .sample(fc.array(fc.constantFrom(...pool), { minLength: 1, maxLength: 10 }), { numRuns: 20_000, seed: 1257 })
        .map((cps) => u(...cps)),
      ...fc
        .sample(fc.array(fc.constantFrom(...narrow), { minLength: 2, maxLength: 8 }), { numRuns: 20_000, seed: 1257 })
        .map((cps) => u(...cps)),
      ...fc.sample(fc.string({ unit: "binary", minLength: 1, maxLength: 16 }), { numRuns: 5000, seed: 1257 }),
      ...[
        [0x1100, 0x301, 0x1161],
        [0x1100, 0x2d, 0x1161, 0x2d, 0x11a8],
        [0x391, 0x301, 0x345],
        [0x3b1, 0x2d, 0x345],
        [0x627, 0x301, 0x653],
        [0x9c7, 0xf39, 0x9be],
        [0xc0, 0x345, 0x2d, 0x5b0],
        [0x1100, 0x1161, 0x345, 0x11a8, 0x345],
      ].map((cps) => u(...cps)),
    ];
    // Each single-pass key once, with what the fixed point is.
    const keys = new Map<string, string>();
    for (const raw of raws) {
      const key = normalizeOnce(raw);
      if (key !== "" && /[^0-9_a-z]/.test(key)) {
        keys.set(key, normalizeTag(raw));
      }
    }
    const list = [...keys.keys()];
    expect(list.filter((key) => keys.get(key) !== key).length).toBeGreaterThan(200);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      accounts(sql);
      const json = JSON.stringify(list);
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT CAST(200000000000000000 + key AS TEXT), 'https://kopje.test/ap/o/' || key, ?2, 'public',
					'2026-10-01T00:00:00.000Z' FROM json_each(?1)`,
        json,
        ALICE,
      );
      sql.exec(
        `INSERT INTO status_tags (status_id, name, public)
				SELECT CAST(200000000000000000 + key AS TEXT), value, 1 FROM json_each(?)`,
        json,
      );
      sql.exec("INSERT INTO tag_follows (account_id, name) SELECT ?2, value FROM json_each(?1)", json, ALICE);
      sql.exec(
        `INSERT INTO featured_tags (id, account_id, name, display_name)
				SELECT CAST(700000000000000000 + key AS TEXT), ?2, value, value FROM json_each(?1)`,
        json,
        CAROL,
      );
      sql.exec(
        `INSERT INTO trend_tags (name, score, max_score, max_score_at)
				SELECT value, 1, 1, '2026-10-01T00:00:00.000Z' FROM json_each(?) WHERE key < 250`,
        json,
      );
      sql.exec(
        `INSERT INTO tag_trend_reviews (name, trendable, reviewed_at)
				SELECT value, 1, '2026-10-01T00:00:00.000Z' FROM json_each(?) WHERE key < 10000`,
        json,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const fixed = (subset: string[]) => [...new Set(subset.map((key) => keys.get(key)!))].toSorted(byText);
      const names = (query: string) =>
        sql
          .exec<{ name: string }>(query)
          .toArray()
          .map((row) => row.name)
          .toSorted(byText);
      const mismatches = sql
        .exec<{ i: number; name: string }>(
          "SELECT CAST(status_id AS INTEGER) - 200000000000000000 AS i, name FROM status_tags",
        )
        .toArray()
        .filter((row) => keys.get(list[row.i]!) !== row.name)
        .map((row) => ({ key: list[row.i], migrated: row.name, normalized: keys.get(list[row.i]!) }));
      expect(mismatches).toEqual([]);
      expect(names("SELECT name FROM tag_follows")).toEqual(fixed(list));
      expect(names("SELECT name FROM featured_tags")).toEqual(fixed(list));
      expect(names("SELECT name FROM trend_tags")).toEqual(fixed(list.slice(0, 250)));
      expect(names("SELECT name FROM tag_trend_reviews")).toEqual(fixed(list.slice(0, 10_000)));
    });
  }, 300_000);

  it("takes its input bound from the writers' own bounds, so every key a writer stored is repaired", () => {
    // A status's hashtag holds at most MAX_RAW_LENGTH UTF-16 code units, and a single pass leaves at most so many code
    // points and bytes for each: NFKC composes across characters but never lengthens, and lowercase, fold and the
    // drop act on each character alone. A received Hashtag's key holds at most MAX_TAG_LENGTH code units; follows,
    // features and reviews hold MAX_TAG_LENGTH code points and TAG_NAME_BYTES bytes.
    let points = 0;
    let bytes = 0;
    for (let cp = 0; cp < 0x110000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) {
        continue;
      }
      const c = u(cp);
      const once = normalizeOnce(c);
      points = Math.max(points, [...once].length / c.length);
      bytes = Math.max(bytes, new TextEncoder().encode(once).length / c.length);
    }
    expect([points, bytes]).toEqual([15, 30]);
    const length = Math.max(MAX_RAW_LENGTH * points, MAX_TAG_LENGTH);
    const byteBound = Math.max(MAX_RAW_LENGTH * bytes, TAG_NAME_BYTES, 4 * MAX_TAG_LENGTH);
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 40 }), (text) => {
        const once = normalizeOnce(text);
        return [...once].length <= points * text.length && new TextEncoder().encode(once).length <= bytes * text.length;
      }),
      { numRuns: 20_000 },
    );
    const bound = `iif(length(CAST(name AS BLOB)) <= ${byteBound},
    iif(instr(CAST(name AS BLOB), x'00') = 0, length(name) <= ${length}, NULL), NULL)`;
    expect(SQL.split(bound)).toHaveLength(6);
    expect(SQL.split(trendTagNameCheckSql("name"))).toHaveLength(3);
    expect(SQL).toContain(`s.visibility IN ${DISTRIBUTABLE_SQL}`);
  }, 60_000);

  it("is declared foreignKeys: unchanged, so its upgrade skips the whole-Store foreign key check", async () => {
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const logs: Record<string, unknown>[] = [];
      const upgraded = await upgradeAll(
        kernel(state, MIGRATIONS.slice(0, at + 1), { log: (entry) => logs.push(entry) }),
      );
      expect(upgraded).toMatchObject({ ok: true, applied: [NAME] });
      expect(logs).toContainEqual(
        expect.objectContaining({ event: "kopje.store.upgrade.start", foreignKeyCheck: "skipped" }),
      );
    });
  });
});

describe("0087_tag_key_fixed_points under stale statistics", () => {
  const NAME = "0087_tag_key_fixed_points";
  const at = NAMES.indexOf(NAME);
  const STATEMENTS = (MIGRATIONS[at]?.sql ?? "")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";\n")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
  const u = (...cps: number[]) => String.fromCodePoint(...cps);
  const [J, G] = [u(0x1100, 0x1161), u(0xac00)];

  // A Store at 0086 with statistics taken over one status, then grown: `unrelated` status_tags rows under ASCII names
  // (the seed's scan reads them, nothing else does), `ranged` public statuses spread over `locals` local accounts and
  // tagged 가 in either spelling, each account (local or one of `remotes` remote ones) featuring both spellings, and
  // each local one following one. Each statement of the file is planned (EXPLAIN QUERY PLAN) and run in turn.
  async function upgradeReads(shape: { unrelated: number; ranged: number; locals: number; remotes: number }) {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const account = (i: number, local: boolean) => {
        const id = String(100000000000000000n + BigInt(i));
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://' || ?2 || '/u/' || ?1, 'u' || ?1, ?3)",
          id,
          local ? "kopje.test" : "remote.test",
          local ? null : "remote.test",
        );
        if (local) {
          sql.exec(
            `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
						VALUES (?1, ?1 || '@example.com', X'00', X'00', 'k')`,
            id,
          );
        }
      };
      account(1, true);
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				VALUES ('200000000000000001', 'https://kopje.test/ap/o/1', '100000000000000001', 'public',
					'2026-10-01T00:00:00.000Z')`,
      );
      sql.exec(
        "INSERT INTO status_tags (status_id, name, public) VALUES ('200000000000000001', 'seed', 1), ('200000000000000001', ?, 1)",
        J,
      );
      sql.exec("ANALYZE");
      for (let i = 2; i <= shape.locals; i++) {
        account(i, true);
      }
      for (let i = 0; i < shape.remotes; i++) {
        account(10_000 + i, false);
      }
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT printf('3%017d', i), 'https://kopje.test/ap/o/u' || i, '100000000000000001', 'public',
					'2026-10-01T00:00:00.000Z' FROM n`,
        shape.unrelated,
      );
      sql.exec(
        `INSERT INTO status_tags (status_id, name, public)
				SELECT id, 'ascii' || substr(id, 12), 1 FROM statuses WHERE id GLOB '3*'`,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT printf('4%017d', i), 'https://kopje.test/ap/o/r' || i,
					CAST(100000000000000001 + i % CAST(?2 AS INTEGER) AS TEXT), 'public', '2026-10-01T00:00:00.000Z' FROM n`,
        shape.ranged,
        shape.locals,
      );
      sql.exec(
        `INSERT INTO status_tags (status_id, name, public)
				SELECT id, CASE WHEN CAST(substr(id, 2) AS INTEGER) % 2 = 0 THEN ?1 ELSE ?2 END, 1 FROM statuses
				WHERE id GLOB '4*'`,
        J,
        G,
      );
      sql.exec(
        `INSERT INTO featured_tags (id, account_id, name, display_name)
				SELECT printf('5%017d', 2 * row_number() OVER (ORDER BY id)), id, ?1, ?1 FROM accounts
				UNION ALL SELECT printf('5%017d', 2 * row_number() OVER (ORDER BY id) + 1), id, ?2, ?2 FROM accounts`,
        J,
        G,
      );
      sql.exec("INSERT INTO tag_follows (account_id, name) SELECT account_id, ?1 FROM local_accounts", J);
      const plans: { statement: string; plan: string[]; read: number }[] = [];
      for (const statement of STATEMENTS) {
        const plan = sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
          .toArray()
          .map((row) => row.detail);
        const cursor = sql.exec(statement);
        cursor.toArray();
        plans.push({ statement, plan, read: cursor.rowsRead });
      }
      const counted = sql
        .exec<{ n: number }>(
          `SELECT sum(statuses_count) AS n FROM featured_tags
					WHERE name = ? AND account_id IN (SELECT account_id FROM local_accounts)`,
          G,
        )
        .one().n;
      return { plans, read: plans.reduce((sum, p) => sum + p.read, 0), counted };
    });
  }

  const planOf = (plans: { statement: string; plan: string[] }[], start: string) =>
    plans.filter((p) => p.statement.startsWith(start)).flatMap((p) => p.plan);

  it("walks status_tags only by name and statuses only by key, under statistics taken before the data grew", async () => {
    const { plans, counted } = await upgradeReads({ unrelated: 20_000, ranged: 2000, locals: 20, remotes: 1000 });
    // Every local account's 100 statuses, and the seed's.
    expect(counted).toBe(2001);
    const lines = plans.flatMap((p) => p.plan);
    // The seed's pass over status_tags is the only scan of status_tags or statuses; the other scans are passes over
    // tag_follows and featured_tags (as 0019's) and over the capped trend tables.
    const scans = lines.filter((line) =>
      /^SCAN (status_tags|statuses|s|tag_follows|featured_tags|f|trend_tags|tag_trend_reviews|o)\b/.test(line),
    );
    expect(scans.filter((line) => /^SCAN (status_tags|statuses|s)\b/.test(line))).toEqual([
      "SCAN status_tags USING COVERING INDEX status_tags_name",
    ]);
    expect(new Set(scans)).toEqual(
      new Set([
        "SCAN f",
        "SCAN f USING COVERING INDEX sqlite_autoindex_tag_follows_1",
        "SCAN featured_tags USING COVERING INDEX sqlite_autoindex_featured_tags_2",
        "SCAN o",
        "SCAN status_tags USING COVERING INDEX status_tags_name",
        "SCAN tag_follows USING COVERING INDEX sqlite_autoindex_tag_follows_1",
        "SCAN tag_trend_reviews",
        "SCAN trend_tags",
      ]),
    );
    // The rows under an old name are read through status_tags_name, then renamed and deleted by their key while the
    // name indexes are rebuilt.
    expect(planOf(plans, "INSERT INTO tag_status_moves")).toContain(
      "SEARCH t USING COVERING INDEX status_tags_name (name=?)",
    );
    for (const statement of ["UPDATE OR IGNORE status_tags", "DELETE FROM status_tags"]) {
      expect(planOf(plans, statement)).toEqual(
        expect.arrayContaining([
          "SEARCH status_tags USING PRIMARY KEY (status_id=?)",
          "SEARCH m USING PRIMARY KEY (status_id=? AND id=?)",
          "SEARCH q USING COVERING INDEX tag_renames_short (name=?)",
        ]),
      );
    }
    const recount = planOf(plans, "INSERT INTO tag_featured_counts");
    expect(recount).toContain("SEARCH t USING COVERING INDEX status_tags_name (name=?)");
    expect(recount).toContain(`SEARCH s USING INDEX ${STATUSES_ID_INDEX} (id=?)`);
    expect(planOf(plans, "INSERT INTO tag_featured_rows")).toContain(
      "SEARCH f USING INDEX featured_tags_account_id (account_id=?)",
    );
    expect(planOf(plans, "UPDATE featured_tags SET (statuses_count")[0]).toMatch(/^SEARCH featured_tags .*\(id=\?\)$/);
    for (const keeps of plans.filter((p) => p.statement.startsWith("INSERT INTO tag_keeps"))) {
      expect(keeps.plan.some((line) => /^SEARCH g .*\(account_id=\? AND name=\?\)$/.test(line))).toBe(true);
    }
    for (const table of ["tag_trend_moves", "tag_review_moves"]) {
      expect(planOf(plans, `INSERT INTO ${table}`)).toContain("SEARCH t USING PRIMARY KEY (name=?)");
    }
    // The nfc recursion reads each piece by key, and its composite by key.
    expect(planOf(plans, "INSERT INTO tag_nfc_out")).toEqual(
      expect.arrayContaining([
        "SEARCH q USING PRIMARY KEY (id=? AND n=?)",
        "SEARCH c USING PRIMARY KEY (first=? AND second=?) LEFT-JOIN",
      ]),
    );
  }, 300_000);

  it("reads each row a bounded number of times, and a key featured by every local account once", async () => {
    const base = { unrelated: 20_000, ranged: 2000, locals: 20, remotes: 1000 };
    const measure = async (shape: typeof base) => (await upgradeReads(shape)).read;
    const before = await measure(base);
    const unrelated = (await measure({ ...base, unrelated: 40_000 })) - before;
    const ranged = (await measure({ ...base, ranged: 4000 })) - before;
    const remotes = (await measure({ ...base, remotes: 2000 })) - before;
    // The same 2,000 statuses over 40 local accounts: the recount reads the key's range once, not once per account.
    const locals = (await measure({ ...base, locals: 40 })) - before;
    console.info({ event: "migration-0087.reads", before, unrelated, ranged, remotes, locals });
    // An unrelated row is read by the seed's scan, and twice by each of the two name indexes' rebuilds.
    expect(unrelated).toBeGreaterThanOrEqual(5 * 20_000);
    expect(unrelated).toBeLessThanOrEqual(5.5 * 20_000);
    // A renamed row: the seed's scan, the moves' seek and their table, the rename's and the delete's lookups by key,
    // both rebuilds, the recount's seek and its status by key.
    expect(ranged).toBeLessThanOrEqual(18 * 2000);
    // A remote account: its two featured rows, read by the seed's pass, both merge passes and the rename.
    expect(remotes).toBeLessThanOrEqual(12 * 2 * 1000);
    // A local account adds its two featured rows and a follow, each read a few times, and nothing per status: a
    // recount that read the key's range for each account featuring it would add 2,000 for each.
    expect(locals).toBeLessThanOrEqual(100 * 20);
  }, 600_000);

  // The rows the file reads on a Store at 0086 with one remote account and one status, where `fill` adds the rows a
  // witness grows.
  async function fileReads(fill: (sql: SqlStorage) => void): Promise<number> {
    const store = freshStore();
    return runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain)
				VALUES ('100000000000000001', 'https://remote.test/u/1', 'u1', 'remote.test')`,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES ('200000000000000001',
					'https://remote.test/o/1', '100000000000000001', 'public', '2026-10-01T00:00:00.000Z')`,
      );
      fill(sql);
      let read = 0;
      for (const statement of STATEMENTS) {
        const cursor = sql.exec(statement);
        cursor.toArray();
        read += cursor.rowsRead;
      }
      return read;
    });
  }

  it("reads a group of names that share a long prefix once for each of its rows", async () => {
    // `count` reviews, each a name of 64 a and a number before the jamo of 가, so each is renamed; a lookup by a
    // prefix of the name would compare each row with every name of the group.
    const reviews = (count: number) =>
      fileReads((sql) =>
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO tag_trend_reviews (name, trendable, reviewed_at)
					SELECT ?2 || printf('%05d', i) || char(0x1100, 0x1161), 1, '2026-10-01T00:00:00.000Z' FROM n`,
          count,
          "a".repeat(64),
        ),
      );
    const small = await reviews(1000);
    const large = await reviews(10_000);
    console.info({ event: "migration-0087.prefix-group", small, large });
    // Each review: the seed's pass, its walk of 72 characters, its pieces, and its merge, in place (an insert would
    // run the cap's trigger, whose count reads the table once a row); the 9,000 after the first cost what they did.
    expect((large - small) / 9000).toBeLessThanOrEqual(small / 1000);
  }, 300_000);

  it("reads a status's renamed hashtags once each, however many it holds", async () => {
    // One status with `count` hashtags under old names (the jamo of 가 and a number of five digits): a lookup of the
    // moved rows by the status alone would compare each with all of them.
    const tagged = (count: number) =>
      fileReads((sql) =>
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
					INSERT INTO status_tags (status_id, name, public)
					SELECT '200000000000000001', char(0x1100, 0x1161) || printf('%05d', i), 1 FROM n`,
          count,
        ),
      );
    const [base, small, large] = [await tagged(10), await tagged(1000), await tagged(2000)];
    console.info({ event: "migration-0087.tag-density", base, small, large });
    // Each hashtag: the seed's pass, its walk, its pieces, its move, rename and delete by key, and the rebuilds; the
    // thousand after the first cost what the first did (a lookup by the status alone would cost twice as much).
    expect((small - base) / 990).toBeLessThanOrEqual(200);
    expect((large - small) / 1000).toBeLessThanOrEqual((1.1 * (small - base)) / 990);
  }, 300_000);
});

describe("0088_handshake_replays", () => {
  const NAME = "0088_handshake_replays";
  const at = NAMES.indexOf(NAME);
  const SAFE = String(SAFE_MS);
  // A local follower and a remote target, and their follow 7.
  const seed = (sql: SqlStorage) => {
    sql.exec(
      `INSERT INTO accounts (id, uri, username, domain) VALUES
				('100000000000000001', 'https://kopje.test/ap/users/alice', 'alice', NULL),
				('100000000000000002', 'https://r.example/users/r', 'r', 'r.example')`,
    );
    sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES ('100000000000000001', 'a@example.com', X'00', X'00', 'k')",
    );
    sql.exec(
      `INSERT INTO follows (id, account_id, target_account_id, state, uri)
				VALUES (7, '100000000000000001', '100000000000000002', 'pending', 'https://kopje.test/f/7')`,
    );
  };

  it("holds the retry columns and indexes of a job table as job-attempts.ts writes them, checking every reference", () => {
    expect(NAMES[at - 1]).toBe("0087_tag_key_fixed_points");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    // The generator's column definitions, as a CREATE TABLE holds them, and its indexes.
    const columns = jobAttemptColumnsSql("handshake_replays")
      .split(";\n")
      .filter((s) => s.trim() !== "")
      .map((s) => s.replace("ALTER TABLE handshake_replays ADD COLUMN ", ""));
    expect(columns).toHaveLength(2);
    for (const column of columns) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain(jobAttemptIndexesSql(HANDSHAKE_REPLAYS));
    expect(sql).toContain(`check_at BETWEEN 0 AND ${SAFE}`);
    expect(JOB_TABLES.at(-2)).toBe(HANDSHAKE_REPLAYS);
  });

  it.each([
    ["SAFE_MS + 1", `${SAFE_MS + 1}`],
    ["a negative time", "-1"],
    // Text that reads as an integer is stored as one, by the column's affinity.
    ["text", "'soon'"],
    ["a real", "1.5"],
    ["a blob", "X'01'"],
    ["NULL", "NULL"],
  ])("refuses a check_at of %s, after admitting 0 and SAFE_MS", async (_name, value) => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      seed(sql);
      sql.exec("INSERT INTO handshake_replays (follow_id, check_at) VALUES (7, 0)");
      sql.exec(`UPDATE handshake_replays SET check_at = ${SAFE}`);
      expect(() => sql.exec(`UPDATE handshake_replays SET check_at = ${value}`)).toThrow(/constraint failed/);
      expect(sql.exec("SELECT CAST(check_at AS TEXT) AS c FROM handshake_replays").one().c).toBe(SAFE);
    });
  });

  it("admits the three retry states at their ends, and refuses every other pair", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      seed(sql);
      sql.exec("INSERT INTO handshake_replays (follow_id, check_at) VALUES (7, 0)");
      const last = MAX_JOB_ATTEMPTS;
      for (const [attempts, due] of [
        ["1", "0"],
        [`${last - 1}`, SAFE],
        [`${last}`, "NULL"],
        ["0", "NULL"],
      ]) {
        sql.exec(`UPDATE handshake_replays SET attempts = ${attempts}, due_at = ${due}`);
      }
      for (const [attempts, due] of [
        ["0", "0"],
        ["1", "NULL"],
        ["1", `${SAFE_MS + 1}`],
        ["1", "-1"],
        [`${last}`, "0"],
        [`${last + 1}`, "NULL"],
        ["-1", "NULL"],
      ]) {
        expect(() => sql.exec(`UPDATE handshake_replays SET attempts = ${attempts}, due_at = ${due}`)).toThrow(
          /constraint failed/,
        );
      }
    });
  });

  it("ends a hold with its follow, and when its uri or state changes, and with no other write", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      seed(sql);
      const held = () => sql.exec("SELECT count(*) AS n FROM handshake_replays").one().n;
      const hold = () => sql.exec("INSERT OR REPLACE INTO handshake_replays (follow_id, check_at) VALUES (7, 0)");
      hold();
      // The same values, and another column: the hold stays.
      sql.exec("UPDATE follows SET uri = uri, state = state, show_reblogs = 0 WHERE id = 7");
      expect(held()).toBe(1);
      sql.exec("UPDATE follows SET uri = 'https://kopje.test/f/7b' WHERE id = 7");
      expect(held()).toBe(0);
      hold();
      sql.exec("UPDATE follows SET uri = NULL WHERE id = 7");
      expect(held()).toBe(0);
      hold();
      sql.exec("UPDATE follows SET state = 'accepted' WHERE id = 7");
      expect(held()).toBe(0);
      hold();
      sql.exec("DELETE FROM follows WHERE id = 7");
      expect(held()).toBe(0);
      expect(() => sql.exec("INSERT INTO handshake_replays (follow_id, check_at) VALUES (8, 0)")).toThrow(
        /FOREIGN KEY constraint failed/,
      );
    });
  });
});

describe("0089_pin_cap", () => {
  const NAME = "0089_pin_cap";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /status_pins: more pins than the account may keep/;
  // Local accounts L (past the limit), S (below it) and T (none); remote accounts R (past its limit) and O.
  const [L, S, T, R, O] = [1, 2, 3, 4, 5].map((i) => `10000000000000000${i}`) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const status = (n: number) => `2${String(n).padStart(17, "0")}`;
  const day = (d: number) => `2026-10-${String(d).padStart(2, "0")}T00:00:00.000Z`;

  it("is declared foreignKeys: 'unchanged', at both limits", () => {
    expect(NAMES[at - 1]).toBe("0088_handshake_replays");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    // The trigger's limits are the writers' constants (0089's header states them).
    expect([PIN_LIMIT, MAX_REMOTE_PINS]).toEqual([5, 20]);
    expect(MIGRATIONS[at]?.sql).toContain(`, ${PIN_LIMIT}, ${MAX_REMOTE_PINS})`);
    expect(MIGRATIONS[at]?.sql).toContain(`LIMIT ${MAX_REMOTE_PINS}))`);
  });

  it("trims each account's pins past its limit, oldest in pin order first, then refuses a pin past it", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      for (const [id, local] of [
        [L, true],
        [S, true],
        [T, true],
        [R, false],
        [O, false],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://x.test/u/' || ?1, 'u' || ?1, ?2)",
          id,
          local ? null : "x.test",
        );
        if (local) {
          sql.exec(
            "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, ?1 || '@x.test', x'00', x'00', 'k')",
            id,
          );
        }
      }
      let n = 0;
      const statusOf = (author: string, visibility = "public") => {
        const id = status(++n);
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					VALUES (?1, 'https://x.test/s/' || ?1, ?2, ?3, '2026-10-01T00:00:00.000Z')`,
          id,
          author,
          visibility,
        );
        return id;
      };
      const pinOf = (account: string, created: string, author = account, visibility = "public") => {
        const id = statusOf(author, visibility);
        sql.exec("INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?)", account, id, created);
        return id;
      };
      // L: eight pins, one of a direct status and one of another account's (the trim counts every row), two at the
      // same time (the later status id is the newer pin), and one of an imported time that sorts after every date.
      const l = [
        pinOf(L, day(1)),
        pinOf(L, day(2)),
        pinOf(L, day(3), L, "direct"),
        pinOf(L, day(4)),
        pinOf(L, day(5), O),
        pinOf(L, day(6)),
        pinOf(L, day(6)),
        pinOf(L, "imported"),
      ];
      const s = [pinOf(S, day(1)), pinOf(S, day(2)), pinOf(S, day(3))];
      const r = Array.from({ length: MAX_REMOTE_PINS + 5 }, (_, i) => pinOf(R, day(i + 1)));
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const pins = (account: string) =>
        sql
          .exec<{ id: string }>(
            "SELECT status_id AS id FROM status_pins WHERE account_id = ? ORDER BY created_at DESC, status_id DESC",
            account,
          )
          .toArray()
          .map((row) => row.id);
      expect(pins(L)).toEqual([l[7], l[6], l[5], l[4], l[3]]);
      expect(pins(S)).toEqual(s.toReversed());
      expect(pins(R)).toEqual(r.slice(5).toReversed());
      expect(pins(T)).toEqual([]);

      const insert = (account: string, id: string, tail = "") =>
        sql.exec(
          `INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?) ${tail}`,
          account,
          id,
          day(20),
        );
      // At the local limit: a new pin is refused; a pin that exists passes an insert that ignores or updates it.
      expect(() => insert(L, statusOf(L))).toThrow(REFUSED);
      insert(L, l[7]!, "ON CONFLICT DO NOTHING");
      insert(L, l[7]!, "ON CONFLICT DO UPDATE SET created_at = excluded.created_at");
      // At the remote limit, alike.
      expect(() => insert(R, statusOf(R))).toThrow(REFUSED);
      insert(R, r[5]!, "ON CONFLICT DO UPDATE SET created_at = excluded.created_at");
      // Below the limit, pins are added up to it.
      insert(S, statusOf(S));
      insert(S, statusOf(S));
      expect(() => insert(S, statusOf(S))).toThrow(REFUSED);
      // A pin moved to an account at its limit is refused; to one below it, and a change of its time, pass.
      expect(() => sql.exec("UPDATE status_pins SET account_id = ? WHERE status_id = ?", L, s[0])).toThrow(REFUSED);
      sql.exec("UPDATE status_pins SET account_id = ? WHERE status_id = ?", T, s[0]);
      sql.exec("UPDATE status_pins SET created_at = ? WHERE account_id = ?", day(21), L);
      expect([pins(L).length, pins(S).length, pins(T).length, pins(R).length]).toEqual([
        PIN_LIMIT,
        PIN_LIMIT - 1,
        1,
        MAX_REMOTE_PINS,
      ]);
    });
  });
});

describe("0090_exact_conversation_seq", () => {
  const NAME = "0090_exact_conversation_seq";
  const at = NAMES.indexOf(NAME);
  const SQL = MIGRATIONS[at]?.sql ?? "";
  const MAX = "9223372036854775807";
  const EXHAUSTED = /the owner's conversation stream sequence is exhausted/;
  const OWNER = "100000000000000001";
  const trigger = (sql: string) => /CREATE TRIGGER conversation_statuses_removed[\s\S]*?\nEND;/.exec(sql)?.[0] ?? "";
  // The refusal 0090 adds, the first statement of the trigger's body.
  const refusal = /\n {2}SELECT RAISE\(ABORT, [^\n]*\n(?: {4}[^\n]*\n)+?(?= {2}UPDATE)/;

  it("makes 0032's trigger again with the refusal first, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0089_pin_cap");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    const before = trigger(MIGRATIONS[NAMES.indexOf("0032_streaming_lists")]?.sql ?? "");
    const after = trigger(SQL);
    expect(after).toMatch(refusal);
    expect(after.replace(refusal, "\n")).toBe(before);
  });

  // A conversation of OWNER holding two statuses, the newer its last, and OWNER's mark at `seq`: the newer status's
  // delete (a status delete cascades to its conversation_statuses row) moves the mark on.
  async function removeLast(migrations: number, seq: string, markType: "INTEGER" | "REAL" = "INTEGER") {
    return runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, migrations)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL)",
        OWNER,
      );
      const [older, newer] = ["200000000000000001", "200000000000000002"];
      for (const id of [older, newer]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
					VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, 'direct', '2026-10-22T00:00:00.000Z')`,
          id,
          OWNER,
        );
      }
      const conversation = sql
        .exec<{ id: number }>(
          `INSERT INTO conversations (account_id, thread, participants, last_status_id, stream_seq)
					VALUES (?1, 't', '[]', ?2, CAST(?3 AS INTEGER)) RETURNING id`,
          OWNER,
          newer,
          seq,
        )
        .one().id;
      for (const id of [older, newer]) {
        sql.exec("INSERT INTO conversation_statuses (conversation_id, status_id) VALUES (?, ?)", conversation, id);
      }
      sql.exec(
        `INSERT INTO stream_conversation_marks (account_id, seq) VALUES (?, CAST(? AS ${markType}))`,
        OWNER,
        seq,
      );
      let error: string | null = null;
      try {
        state.storage.transactionSync(() => sql.exec("DELETE FROM statuses WHERE id = ?", newer));
      } catch (caught) {
        error = caught instanceof Error ? caught.message : "not an Error";
      }
      const read = (query: string) => sql.exec<Record<string, SqlStorageValue>>(query, OWNER).one();
      return {
        error,
        mark: read(
          "SELECT CAST(seq AS TEXT) AS seq, typeof(seq) AS type FROM stream_conversation_marks WHERE account_id = ?",
        ),
        conversation: read(
          `SELECT CAST(stream_seq AS TEXT) AS seq, typeof(stream_seq) AS type, last_status_id AS last
						FROM conversations WHERE account_id = ?`,
        ),
      };
    });
  }

  it("refuses the increment at the largest INTEGER, as requireExactIncrement does, and moves the mark below it", async () => {
    // At 2^63 - 1 the delete is refused and rolls back: the mark, the conversation and the status stay as they were.
    const exhausted = await removeLast(at + 1, MAX);
    expect(exhausted.error).toMatch(EXHAUSTED);
    expect([exhausted.mark, exhausted.conversation]).toEqual([
      { seq: MAX, type: "integer" },
      { seq: MAX, type: "integer", last: "200000000000000002" },
    ]);
    // One below it, the mark and the conversation take 2^63 - 1, an INTEGER, and the older status is the last.
    const below = await removeLast(at + 1, "9223372036854775806");
    expect(below.error).toBeNull();
    expect([below.mark, below.conversation]).toEqual([
      { seq: MAX, type: "integer" },
      { seq: MAX, type: "integer", last: "200000000000000001" },
    ]);
    // A mark stored as a REAL (the column's INTEGER affinity keeps one only when no INTEGER holds its value) has no
    // next INTEGER either: the delete is refused.
    const real = await removeLast(at + 1, "1e19", "REAL");
    expect(real.error).toMatch(EXHAUSTED);
    expect([real.mark, real.conversation]).toEqual([
      { seq: "1.0e+19", type: "real" },
      { seq: "1", type: "integer", last: "200000000000000002" },
    ]);
    // Before 0090 the same delete stored a REAL in both (DATA-6).
    const before = await removeLast(at, MAX);
    expect([before.error, before.mark.type, before.conversation.type]).toEqual([null, "real", "real"]);
  });
});

describe("0091_live_local_quotes", () => {
  const NAME = "0091_live_local_quotes";
  const at = NAMES.indexOf(NAME);
  // Local account L, remote account R; R's original O, which every quote below quotes.
  const [L, R] = ["100000000000000001", "100000000000000002"];
  const O = "200000000000000000";
  const status = (n: number) => `2000000000000000${String(n).padStart(2, "0")}`;

  it("follows 0090, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0090_exact_conversation_seq");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("backfills the copy, keeps it to its quoting status's withdrawn through every write, and indexes the live local quotes", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      for (const [id, domain] of [
        [L, null],
        [R, "x.test"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://x.test/u/' || ?1, 'u' || ?1, ?2)",
          id,
          domain,
        );
      }
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'l@x.test', x'00', x'00', 'k')",
        L,
      );
      const statusOf = (id: string, author: string, withdrawn: 0 | 1) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, withdrawn)
						VALUES (?1, 'https://x.test/s/' || ?1, ?2, 'public', '2026-11-01T00:00:00.000Z', ?3)`,
          id,
          author,
          withdrawn,
        );
      // A quote of O by the status `id` in `quoteState` (a deleted one names no target), its copy given explicitly
      // when `copy` is.
      const quoteOf = (id: string, local: 0 | 1, quoteState = "pending", copy?: 0 | 1) =>
        sql.exec(
          `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, local, updated_at
							${copy === undefined ? "" : ", withdrawn"})
						VALUES (?1, 'https://x.test/s/' || ?2, CASE WHEN ?3 <> 'deleted' THEN ?2 END,
							CASE WHEN ?3 <> 'deleted' THEN ?4 END, ?3, ?5, '2026-11-01T00:00:00.000Z'${copy === undefined ? "" : ", ?6"})`,
          id,
          O,
          quoteState,
          R,
          local,
          ...(copy === undefined ? [] : [copy]),
        );
      statusOf(O, R, 0);
      // Before 0091: a live and a withdrawn local quote in each state, and a received quote whose status is withdrawn.
      const states = ["pending", "accepted", "rejected", "revoked", "deleted"] as const;
      states.forEach((s, i) => {
        statusOf(status(2 * i + 1), L, 0);
        quoteOf(status(2 * i + 1), 1, s);
        statusOf(status(2 * i + 2), L, 1);
        quoteOf(status(2 * i + 2), 1, s);
      });
      statusOf(status(20), R, 1);
      quoteOf(status(20), 0);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const copies = () =>
        Object.fromEntries(
          sql
            .exec<{ id: string; withdrawn: number }>("SELECT status_id AS id, withdrawn FROM quotes ORDER BY status_id")
            .toArray()
            .map((row) => [row.id, row.withdrawn]),
        );
      const live = () =>
        sql
          .exec<{ id: string }>(
            `SELECT status_id AS id FROM quotes INDEXED BY quotes_local_live
							WHERE quoted_status_id = ? AND local = 1 AND withdrawn = 0 ORDER BY status_id`,
            O,
          )
          .toArray()
          .map((row) => row.id);
      // The backfill: each local quote takes its status's withdrawn; the received one stays 0.
      expect(copies()).toEqual({
        ...Object.fromEntries(states.flatMap((_s, i) => [[status(2 * i + 1), 0] as const, [status(2 * i + 2), 1]])),
        [status(20)]: 0,
      });
      // The index holds the live local quotes that name O, in every state but deleted (which names no target).
      expect(live()).toEqual([status(1), status(3), status(5), status(7)]);

      const set = (query: string, ...params: SqlStorageValue[]) =>
        state.storage.transactionSync(() => sql.exec(query, ...params));
      // statuses.withdrawn 0 -> 1 and 1 -> 0 move a local copy; a remote status's leaves its received quote at 0.
      set("UPDATE statuses SET withdrawn = 1 WHERE id = ?", status(1));
      set("UPDATE statuses SET withdrawn = 0 WHERE id = ?", status(4));
      set("UPDATE statuses SET withdrawn = 0 WHERE id = ?", status(20));
      set("UPDATE statuses SET withdrawn = 1 WHERE id = ?", status(20));
      expect([copies()[status(1)], copies()[status(4)], copies()[status(20)]]).toEqual([1, 0, 0]);
      // A quote inserted under a withdrawn status takes 1; one given an inconsistent value either way, the rule's.
      statusOf(status(30), L, 1);
      quoteOf(status(30), 1);
      statusOf(status(31), L, 1);
      quoteOf(status(31), 1, "pending", 0);
      statusOf(status(32), L, 0);
      quoteOf(status(32), 1, "pending", 1);
      statusOf(status(33), R, 1);
      quoteOf(status(33), 0, "pending", 1);
      expect([status(30), status(31), status(32), status(33)].map((id) => copies()[id])).toEqual([1, 1, 0, 0]);
      // A direct write of the copy is put back.
      set("UPDATE quotes SET withdrawn = 1 WHERE status_id = ?", status(32));
      set("UPDATE quotes SET withdrawn = 0 WHERE status_id = ?", status(30));
      expect([copies()[status(32)], copies()[status(30)]]).toEqual([0, 1]);
      // local 1 -> 0 clears the copy, 0 -> 1 takes the status's.
      set("UPDATE quotes SET local = 0 WHERE status_id = ?", status(30));
      expect(copies()[status(30)]).toBe(0);
      set("UPDATE quotes SET local = 1 WHERE status_id = ?", status(30));
      expect(copies()[status(30)]).toBe(1);
      // status_id moved to a live status takes its 0, to a withdrawn one its 1.
      statusOf(status(40), L, 0);
      set("UPDATE quotes SET status_id = ? WHERE status_id = ?", status(40), status(30));
      statusOf(status(41), L, 1);
      set("UPDATE quotes SET status_id = ? WHERE status_id = ?", status(41), status(32));
      expect([copies()[status(40)], copies()[status(41)]]).toEqual([0, 1]);
      // The CHECK is the column's stored bound.
      expect(() => set("UPDATE quotes SET withdrawn = 2 WHERE status_id = ?", status(3))).toThrow(/CHECK/);
      // The index holds exactly the live local quotes: the rows a scan of the table finds with the same terms.
      const scanned = sql
        .exec<{ id: string }>(
          `SELECT status_id AS id FROM quotes NOT INDEXED
						WHERE quoted_status_id = ? AND local = 1 AND withdrawn = 0 ORDER BY status_id`,
          O,
        )
        .toArray()
        .map((row) => row.id);
      expect(live()).toEqual(scanned);
      expect(scanned).toEqual([status(3), status(4), status(5), status(7), status(40)]);
    });
  });
});

describe("0092_reject_replays", () => {
  const NAME = "0092_reject_replays";
  const at = NAMES.indexOf(NAME);
  const SAFE = String(SAFE_MS);
  const LOCAL = /reject_replays: the follower is local/;
  const FULL = /reject_replays: more held Rejects than an account may keep/;
  // Local accounts L1, L2 and remote accounts remote(1..n), each of its own domain.
  const L1 = "100000000000000001";
  const L2 = "100000000000000002";
  const remote = (n: number) => `3${String(n).padStart(17, "0")}`;
  const seed = (sql: SqlStorage, remotes: number) => {
    for (const id of [L1, L2]) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?1, 'u' || ?1, NULL)",
        id,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, ?1 || '@x.test', X'00', X'00', 'k')",
        id,
      );
    }
    sql.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT printf('3%017d', i), 'https://r' || i || '.example/u', 'r', 'r' || i || '.example' FROM n`,
      remotes,
    );
  };
  const hold = (sql: SqlStorage, account: string, follower: string, uri: string | null = "https://r.example/f") =>
    sql.exec(
      "INSERT INTO reject_replays (account_id, follower_id, follow_uri, edge_id, check_at) VALUES (?, ?, ?, ?, 0)",
      account,
      follower,
      uri,
      uri === null ? 7 : null,
    );
  const upgraded = async (state: DurableObjectState) =>
    expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });

  it("follows 0091, holds the retry columns and indexes of a job table as job-attempts.ts writes them, and the writers' constants", () => {
    expect(NAMES[at - 1]).toBe("0091_live_local_quotes");
    // A new table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    const columns = jobAttemptColumnsSql("reject_replays")
      .split(";\n")
      .filter((s) => s.trim() !== "")
      .map((s) => s.replace("ALTER TABLE reject_replays ADD COLUMN ", ""));
    expect(columns).toHaveLength(2);
    for (const column of columns) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain(jobAttemptIndexesSql(REJECT_REPLAYS));
    expect(sql).toContain(`check_at BETWEEN 0 AND ${SAFE}`);
    // ACTIVITY_ID_LIMIT in JSON-escaped bytes (its quotes added), and the raw length no escape can carry past it.
    expect([ACTIVITY_ID_LIMIT + 2, Math.floor(ACTIVITY_ID_LIMIT / 6)]).toEqual([4098, 682]);
    expect(sql).toContain(
      "length(CAST(follow_uri AS BLOB)) <= 682 OR length(CAST(json_quote(follow_uri) AS BLOB)) <= 4098",
    );
    // The writer's acceptance rule is the CHECK's (HOLD_REJECT shares it, so the hold never fails on it).
    const spaced = (text: string) => text.replace(/\s+/g, " ");
    expect(spaced(sql)).toContain(spaced(`follow_uri IS NULL OR ${heldFollowUriSql("follow_uri")}`));
    expect(HELD_REJECTS_PER_ACCOUNT).toBe(100);
    expect(sql.match(/LIMIT 100\)\) >= 100;/g)).toHaveLength(2);
    expect(JOB_TABLES.at(-1)).toBe(REJECT_REPLAYS);
    expect(REJECT_REPLAYS.family).toBe(HANDSHAKE_REPLAYS.family);
  });

  it("admits a Follow id at its bounds and refuses one past them, NUL, empty, a blob, and a hold naming both or neither", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      seed(sql, 1);
      const set = (uri: SqlStorageValue, edge: SqlStorageValue = null) =>
        sql.exec("UPDATE reject_replays SET follow_uri = ?, edge_id = ?", uri, edge);
      hold(sql, L1, remote(1));
      const control = "\u0001";
      // 4,096 escaped bytes or fewer: ASCII at the raw bound, 682 control characters (6 bytes each escaped), an
      // astral character's 4 bytes, two-byte characters, and quotes (2 bytes each escaped).
      for (const ok of [
        "a".repeat(ACTIVITY_ID_LIMIT),
        control.repeat(682),
        `${"a".repeat(ACTIVITY_ID_LIMIT - 4)}😀`,
        "é".repeat(ACTIVITY_ID_LIMIT / 2),
        '"'.repeat(ACTIVITY_ID_LIMIT / 2),
      ]) {
        expect(withinIdentityBound(ok, ACTIVITY_ID_LIMIT)).toBe(true);
        set(ok);
      }
      for (const past of [
        "a".repeat(ACTIVITY_ID_LIMIT + 1),
        control.repeat(683),
        `${"a".repeat(ACTIVITY_ID_LIMIT - 3)}😀`,
        '"'.repeat(ACTIVITY_ID_LIMIT / 2 + 1),
        "a\u0000b",
        "",
        blob("a"),
      ]) {
        if (typeof past === "string" && past.length > 0 && !past.includes("\u0000")) {
          expect(withinIdentityBound(past, ACTIVITY_ID_LIMIT)).toBe(false);
        }
        expect(() => set(past)).toThrow(/reject_replays_follow_uri/);
      }
      // A malformed UTF-8 Follow id is stored as its bytes: the replay judges it.
      sql.exec("UPDATE reject_replays SET follow_uri = CAST(X'68ff' AS TEXT)");
      expect(sql.exec("SELECT hex(CAST(follow_uri AS BLOB)) AS h FROM reject_replays").one().h).toBe("68FF");
      expect(() => set(null, null)).toThrow(/reject_replays_name/);
      expect(() => set("https://r.example/f", 7)).toThrow(/reject_replays_name/);
    });
  });

  it("admits any 64-bit edge id and numeric text as its integer, and refuses other text, a real and a blob", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      seed(sql, 1);
      hold(sql, L1, remote(1), null);
      const edge = () => sql.exec("SELECT CAST(edge_id AS TEXT) AS e, typeof(edge_id) AS t FROM reject_replays").one();
      for (const value of ["-9223372036854775808", "9223372036854775807", "0", "-1", "9007199254740993"]) {
        sql.exec(`UPDATE reject_replays SET edge_id = ${value}`);
        expect(edge()).toEqual({ e: value, t: "integer" });
      }
      sql.exec("UPDATE reject_replays SET edge_id = '42'");
      expect(edge()).toEqual({ e: "42", t: "integer" });
      for (const value of ["'abc'", "1.5", "X'01'", "'9223372036854775808'", "''"]) {
        expect(() => sql.exec(`UPDATE reject_replays SET edge_id = ${value}`)).toThrow(/reject_replays_edge_id/);
      }
    });
  });

  it.each([
    ["SAFE_MS + 1", `${SAFE_MS + 1}`],
    ["a negative time", "-1"],
    ["text", "'soon'"],
    ["a real", "1.5"],
    ["a blob", "X'01'"],
    ["NULL", "NULL"],
  ])("refuses a check_at of %s, after admitting 0 and SAFE_MS", async (_name, value) => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      seed(sql, 1);
      hold(sql, L1, remote(1));
      sql.exec(`UPDATE reject_replays SET check_at = ${SAFE}`);
      expect(() => sql.exec(`UPDATE reject_replays SET check_at = ${value}`)).toThrow(/constraint failed/);
      expect(sql.exec("SELECT CAST(check_at AS TEXT) AS c FROM reject_replays").one().c).toBe(SAFE);
    });
  });

  it("admits the three retry states at their ends, and refuses every other pair", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      seed(sql, 1);
      hold(sql, L1, remote(1));
      const last = MAX_JOB_ATTEMPTS;
      for (const [attempts, due] of [
        ["1", "0"],
        [`${last - 1}`, SAFE],
        [`${last}`, "NULL"],
        ["0", "NULL"],
      ]) {
        sql.exec(`UPDATE reject_replays SET attempts = ${attempts}, due_at = ${due}`);
      }
      for (const [attempts, due] of [
        ["0", "0"],
        ["1", "NULL"],
        ["1", `${SAFE_MS + 1}`],
        ["1", "-1"],
        [`${last}`, "0"],
        [`${last + 1}`, "NULL"],
        ["-1", "NULL"],
      ]) {
        expect(() => sql.exec(`UPDATE reject_replays SET attempts = ${attempts}, due_at = ${due}`)).toThrow(
          /constraint failed/,
        );
      }
    });
  });

  it("refuses a local follower and a new pair past the cap on insert and update, and passes an existing pair at the cap", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      const cap = HELD_REJECTS_PER_ACCOUNT;
      seed(sql, cap + 2);
      // A local follower, by its stored domain; a missing account passes the guard and fails the reference.
      expect(() => hold(sql, L1, L2)).toThrow(LOCAL);
      expect(() => hold(sql, L1, "399999999999999999")).toThrow(/FOREIGN KEY constraint failed/);
      expect(() => hold(sql, "399999999999999999", remote(1))).toThrow(/FOREIGN KEY constraint failed/);
      for (let i = 1; i <= cap; i++) {
        hold(sql, L1, remote(i));
      }
      const count = (account: string) =>
        sql.exec("SELECT count(*) AS n FROM reject_replays WHERE account_id = ?", account).one().n;
      expect(count(L1)).toBe(cap);
      // The 101st new pair is refused; an existing pair's upsert passes and replaces its identity.
      expect(() => hold(sql, L1, remote(cap + 1))).toThrow(FULL);
      sql.exec(
        `INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at) VALUES (?, ?, 'https://r.example/g2', 5)
					ON CONFLICT (account_id, follower_id) DO UPDATE SET follow_uri = excluded.follow_uri, check_at = excluded.check_at`,
        L1,
        remote(1),
      );
      expect(
        sql.exec("SELECT follow_uri, check_at FROM reject_replays WHERE follower_id = ?", remote(1)).one(),
      ).toEqual({ follow_uri: "https://r.example/g2", check_at: 5 });
      expect(count(L1)).toBe(cap);
      // An update: a row moved into a full account is refused, a new remote follower within it passes, a local one not.
      hold(sql, L2, remote(cap + 1));
      const move = (set: string, value: string, account: string, follower: string) =>
        sql.exec(
          `UPDATE reject_replays SET ${set} = ? WHERE account_id = ? AND follower_id = ?`,
          value,
          account,
          follower,
        );
      expect(() => move("account_id", L1, L2, remote(cap + 1))).toThrow(FULL);
      move("follower_id", remote(cap + 2), L1, remote(1));
      expect(() => move("follower_id", L2, L1, remote(2))).toThrow(LOCAL);
      // Another column changes without the guard.
      sql.exec("UPDATE reject_replays SET check_at = 9 WHERE account_id = ?", L1);
      expect(count(L1)).toBe(cap);
      expect(count(L2)).toBe(1);
    });
  });

  it("ends a pair's hold when a remote follower's follow of the local account is stored, and writes nothing for any other follow", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      seed(sql, 3);
      hold(sql, L1, remote(1));
      hold(sql, L2, remote(1));
      hold(sql, L1, remote(2));
      const held = () =>
        sql
          .exec<{ a: string; f: string }>("SELECT account_id AS a, follower_id AS f FROM reject_replays ORDER BY a, f")
          .toArray()
          .map((r) => `${r.a}:${r.f}`);
      let id = 0;
      // The rows a follow insert writes: its own, and those of the triggers that fire.
      const follow = (follower: string, target: string) => {
        const before = sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
        sql.exec(
          "INSERT INTO follows (id, account_id, target_account_id, state, uri) VALUES (?, ?, ?, 'pending', NULL)",
          ++id,
          follower,
          target,
        );
        return sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n - before;
      };
      const base = follow(remote(3), L2);
      // local -> remote, local -> local, remote -> remote: the follow and its usual rows only.
      expect(follow(L1, remote(1))).toBe(base);
      expect(follow(L2, L1)).toBe(base);
      expect(follow(remote(2), remote(1))).toBe(base);
      expect(held()).toEqual([`${L1}:${remote(1)}`, `${L1}:${remote(2)}`, `${L2}:${remote(1)}`]);
      // remote(1) -> L1 ends L1's hold of remote(1) only.
      expect(follow(remote(1), L1)).toBe(base + 1);
      expect(held()).toEqual([`${L1}:${remote(2)}`, `${L2}:${remote(1)}`]);
      // The follower's delete cascades its holds (the purge deletes them first).
      sql.exec("DELETE FROM follows WHERE account_id = ?1 OR target_account_id = ?1", remote(2));
      sql.exec("DELETE FROM accounts WHERE id = ?", remote(2));
      expect(held()).toEqual([`${L2}:${remote(1)}`]);
    });
  });

  it("walks the account's prefix of the unique key alone for the cap, and seeks each pair, under stale statistics", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      const cap = HELD_REJECTS_PER_ACCOUNT;
      seed(sql, 3_000);
      hold(sql, L1, remote(1));
      // L2's key follows L1's: a walk of L1's prefix reads one entry past it, before and after the growth.
      hold(sql, L2, remote(1));
      // Statistics taken while the table held two rows.
      sql.exec("ANALYZE");
      sql.exec(
        `INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at)
					SELECT ?1, id, 'https://r.example/f', 0 FROM accounts WHERE domain IS NOT NULL AND id > ?2 AND id < ?3`,
        L1,
        remote(1),
        remote(cap),
      );
      // L1 holds cap - 1 pairs: a new pair passes after the cap's walk; an existing pair's upsert seeks it.
      const reads = (follower: string) => {
        const cursor = sql.exec(
          `INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at) VALUES (?, ?, 'https://r.example/x', 0)
						ON CONFLICT (account_id, follower_id) DO UPDATE SET check_at = excluded.check_at`,
          L1,
          follower,
        );
        cursor.toArray();
        return cursor.rowsRead;
      };
      const existing = reads(remote(1));
      const fresh = reads(remote(cap));
      sql.exec("DELETE FROM reject_replays WHERE account_id = ? AND follower_id = ?", L1, remote(cap));
      // 30 other local accounts at the cap, with keys on both sides of L1's: no read for L1 grows with them.
      for (let i = 0; i < 30; i++) {
        const other = `${i < 15 ? 0 : 2}${String(i).padStart(17, "0")}`;
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?1, 'u' || ?1, NULL)",
          other,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, ?1 || '@x.test', X'00', X'00', 'k')",
          other,
        );
        sql.exec(
          `INSERT INTO reject_replays (account_id, follower_id, follow_uri, check_at)
						SELECT ?1, id, 'https://r.example/f', 0 FROM accounts WHERE domain IS NOT NULL ORDER BY id LIMIT ?2`,
          other,
          cap,
        );
      }
      expect(sql.exec("SELECT count(*) AS n FROM reject_replays").one().n).toBe(30 * cap + cap);
      sql.exec("ANALYZE sqlite_schema");
      expect([reads(remote(1)), reads(remote(cap))]).toEqual([existing, fresh]);
      // The cap's walk: at most 100 entries of L1's prefix, besides a handful of key lookups.
      expect(fresh).toBeGreaterThanOrEqual(cap - 1);
      expect(fresh).toBeLessThanOrEqual(cap + 10);
      expect(existing).toBeLessThanOrEqual(10);
      // The guard's and the trigger's statements as plans: each a seek of a named index.
      const plan = (query: string, ...params: SqlStorageValue[]) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
          .toArray()
          .map((r) => r.detail);
      expect(plan("SELECT count(*) FROM (SELECT 1 FROM reject_replays WHERE account_id = ? LIMIT 100)", L1)).toEqual([
        "CO-ROUTINE (subquery-1)",
        "SEARCH reject_replays USING COVERING INDEX sqlite_autoindex_reject_replays_1 (account_id=?)",
        "SCAN (subquery-1)",
      ]);
      expect(plan("DELETE FROM reject_replays WHERE account_id = ? AND follower_id = ?", L1, remote(1))).toEqual([
        "SEARCH reject_replays USING INDEX sqlite_autoindex_reject_replays_1 (account_id=? AND follower_id=?)",
      ]);
      expect(plan("SELECT 1 FROM reject_replays WHERE follower_id = ?", remote(1))).toEqual([
        "SEARCH reject_replays USING COVERING INDEX reject_replays_follower (follower_id=?)",
      ]);
    });
  }, 60_000);

  // D5's late-local order: an import writes accounts (parents first), then local_accounts(A), the hold (A, F), and
  // local_accounts(F) last. The guard reads F's stored domain, which its accounts row holds before any hold, so it
  // refuses the hold whatever order local_accounts takes.
  it("refuses a hold of a local follower whose local_accounts row comes after it (D5, late-local order)", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      await upgraded(state);
      const sql = state.storage.sql;
      const F = "100000000000000009";
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/f', 'f', NULL)",
        F,
      );
      seed(sql, 0);
      expect(sql.exec("SELECT 1 FROM local_accounts WHERE account_id = ?", F).toArray()).toEqual([]);
      expect(() => hold(sql, L1, F)).toThrow(LOCAL);
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'f@x.test', X'00', X'00', 'k')",
        F,
      );
      expect(sql.exec("SELECT count(*) AS n FROM reject_replays").one().n).toBe(0);
    });
  });

  it("holds a Reject queued before it, once the requester is suspended after the upgrade (P18)", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seed(sql, 1);
      const r = remote(1);
      sql.exec(
        "UPDATE accounts SET inbox_url = uri || '/inbox', shared_inbox_url = 'https://r1.example/inbox' WHERE id = ?",
        r,
      );
      // The previous release's Reject of r's request, queued with its delivery (the builder is unchanged). The current
      // expansion reads delivery_hosts (0112_delivery_hosts); an empty stand-in, dropped before the upgrade, answers
      // that every host is available, as the previous release had none unavailable.
      sql.exec("CREATE TABLE delivery_hosts (host TEXT PRIMARY KEY, unavailable_since INTEGER)");
      const db = new Db(sql, (fn) => state.storage.transactionSync(fn));
      const recorded = state.storage.transactionSync(() =>
        recordOutbound(
          db,
          L1,
          followAnswerActivity("Reject", {
            localActorUri: `https://kopje.test/ap/users/${L1}`,
            followerUri: "https://r1.example/u",
            followerId: r,
            followUri: "https://r1.example/follows/1",
            edgeId: "",
          }),
          NOW,
        ),
      );
      expect(recorded).toBe(true);
      sql.exec("DROP TABLE delivery_hosts");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // The current claim reads tables that later migrations add.
      expect(await upgradeAll(kernel(state, MIGRATIONS))).toMatchObject({ ok: true });
      sql.exec(
        "UPDATE accounts SET suspended_at = '2026-11-01T00:00:00.000Z', suspension_source = 'account' WHERE id = ?",
        r,
      );
      const claim = state.storage.transactionSync(() =>
        claimDeliveries.run(sql, { now: NOW, leaseToken: "p18" }, (fn) => state.storage.transactionSync(fn)),
      );
      expect(claim.deliveries).toEqual([]);
      expect(sql.exec("SELECT account_id, follower_id, follow_uri, edge_id FROM reject_replays").toArray()).toEqual([
        { account_id: L1, follower_id: r, follow_uri: "https://r1.example/follows/1", edge_id: null },
      ]);
    });
  });
});

describe("0093_annual_reports", () => {
  const NAME = "0093_annual_reports";
  const at = NAMES.indexOf(NAME);
  const SETTING = /instance_settings: a value past its stored bound/;
  const label = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v));
  const OWNER = "100000000000000001";
  const STAMP = "2026-12-10T00:00:00.000Z";
  // The file's statements, comments and blank runs left out.
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const upgraded = async (state: DurableObjectState) => {
    expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
    state.storage.sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?1, 'owner', NULL)",
      OWNER,
    );
    state.storage.sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'o@x.test', X'00', X'00', 'k')",
      OWNER,
    );
  };

  it("follows 0092, writes the generator's statements and triggers, and checks every reference", () => {
    expect(NAMES[at - 1]).toBe("0092_reject_replays");
    // A new table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect(Object.keys(WRAPSTODON_SETTING_BOUNDS)).toEqual(["wrapstodon"]);
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect(statements(sql)).toBe(
      statements(
        `${annualReportsMigrationSql({ bytes: TAG_NAME_BYTES, length: MAX_TAG_LENGTH })}\n${emitTriggers([
          "instance_settings_wrapstodon_insert",
          "instance_settings_wrapstodon_update",
        ])}`,
      ),
    );
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("deletes a wrapstodon row past its bound that a pre-0093 Store holds, and keeps one within it", async () => {
    for (const [value, kept] of [
      ["on", false],
      ["TRUE", false],
      [blob("true"), false],
      [1, false],
      ["true", true],
      ["false", true],
    ] as const) {
      const store = freshStore();
      await runInDurableObject(store, async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
        sql.exec("INSERT INTO instance_settings (name, value) VALUES ('wrapstodon', ?), ('title', 'Herd')", value);
        expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({
          ok: true,
          applied: [NAME],
        });
        expect(sql.exec("SELECT name, value FROM instance_settings ORDER BY name").toArray(), label(value)).toEqual([
          { name: "title", value: "Herd" },
          ...(kept ? [{ name: "wrapstodon", value }] : []),
        ]);
      });
    }
  });

  it("bounds the setting on insert, update, rename and upsert, for this name only", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgraded(state);
      const NAME_ = "wrapstodon";
      for (const value of ["true", "false"]) {
        sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", NAME_, value);
        sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", value, NAME_);
        expect(storedSetting(NAME_, value)).toBe(value);
      }
      for (const value of ["on", "", "TRUE", "true ", "1", blob("true"), 1, null]) {
        expect(
          () => sql.exec("INSERT OR REPLACE INTO instance_settings (name, value) VALUES (?, ?)", NAME_, value),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
        expect(
          () => sql.exec("UPDATE instance_settings SET value = ? WHERE name = ?", value, NAME_),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
        expect(
          () =>
            sql.exec(
              "INSERT INTO instance_settings (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = ?2",
              NAME_,
              value,
            ),
          label(value),
        ).toThrow(/instance_settings: a value past its stored bound|NOT NULL/);
      }
      expect(storedSetting(NAME_, "yes")).toBeNull();
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'on')");
      expect(() => sql.exec("UPDATE instance_settings SET name = 'wrapstodon' WHERE name = 'domain'")).toThrow(SETTING);
      expect(sql.exec("SELECT value FROM instance_settings WHERE name = 'wrapstodon'").one().value).toBe("false");
    });
  });

  it("holds each column to its CHECK at both ends of its domain, on insert and update", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgraded(state);
      const refused = /CHECK constraint failed|NOT NULL/;
      const base: Record<string, SqlStorageValue> = {
        account_id: OWNER,
        year: 2026,
        archetype: "oracle",
        statuses: 0,
        followers: 0,
        top_status_id: null,
        top_hashtag: null,
        top_hashtag_uses: null,
        viewed_at: null,
        created_at: STAMP,
      };
      const insert = (row: Record<string, SqlStorageValue>) => {
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO annual_reports (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
        sql.exec("DELETE FROM annual_reports");
      };
      const MAX = Number.MAX_SAFE_INTEGER;
      const name = (bytes: number, char = "a") => char.repeat(bytes);
      const accepted: Record<string, SqlStorageValue>[] = [
        { year: 1 },
        { year: 9999 },
        ...ANNUAL_REPORT_ARCHETYPES.map((archetype) => ({ archetype })),
        { statuses: MAX, followers: MAX },
        { top_status_id: "000000000000000000" },
        { top_hashtag: "a", top_hashtag_uses: 2 },
        { top_hashtag: name(MAX_TAG_LENGTH), top_hashtag_uses: MAX },
        // MAX_TAG_LENGTH characters of four bytes each fill TAG_NAME_BYTES.
        { top_hashtag: "😀".repeat(MAX_TAG_LENGTH), top_hashtag_uses: 2 },
        { viewed_at: "0000-01-01T00:00:00.000Z", created_at: "9999-12-31T23:59:59.999Z" },
      ];
      for (const change of accepted) {
        expect(() => insert({ ...base, ...change }), label(change)).not.toThrow();
      }
      const past: Record<string, SqlStorageValue>[] = [
        { year: 0 },
        { year: 10000 },
        { year: 2026.5 },
        { year: "2026x" },
        { year: blob("2026") },
        { archetype: "Oracle" },
        { archetype: "oracle\u0000" },
        { archetype: blob("oracle") },
        { statuses: -1 },
        { followers: String(MAX + 1) },
        { statuses: 2.5 },
        { followers: "12x" },
        { top_status_id: "10000000000000001" },
        { top_status_id: "1000000000000000a" },
        { top_status_id: "10000000000000000\u0000" },
        { top_status_id: blob("100000000000000001") },
        { top_hashtag: "", top_hashtag_uses: 2 },
        { top_hashtag: name(MAX_TAG_LENGTH + 1, "é"), top_hashtag_uses: 2 },
        { top_hashtag: "a\u0000b", top_hashtag_uses: 2 },
        { top_hashtag: blob("tag"), top_hashtag_uses: 2 },
        { top_hashtag: "tag", top_hashtag_uses: 1 },
        { top_hashtag: "tag", top_hashtag_uses: 2.5 },
        { top_hashtag: "tag", top_hashtag_uses: "3x" },
        { top_hashtag: "tag" },
        { top_hashtag_uses: 2 },
        { created_at: "x".repeat(24) },
        { created_at: "2026-12-10T24:00:00.000Z" },
        { created_at: "2026-12-10T00:00:00.00é" },
        { created_at: "2026-12-10T00:00:00.000\u0000" },
        { created_at: blob(STAMP) },
        { created_at: 20261210 },
        { created_at: null },
        { viewed_at: "2026-12-10" },
      ];
      for (const change of past) {
        expect(() => insert({ ...base, ...change }), label(change)).toThrow(refused);
      }
      // Bytes SQLite's length() counts as no character (continuation bytes, as an import may hold) meet the byte bound
      // alone: TAG_NAME_BYTES of them pass, one more is refused.
      const continuation = (bytes: number) => new Uint8Array(bytes).fill(0x80).buffer;
      const rawName = (bytes: number) =>
        sql.exec(
          `INSERT INTO annual_reports (account_id, year, archetype, statuses, followers, top_hashtag, top_hashtag_uses,
						created_at) VALUES (?, 2026, 'oracle', 0, 0, CAST(? AS TEXT), 2, ?)`,
          OWNER,
          continuation(bytes),
          STAMP,
        );
      rawName(TAG_NAME_BYTES);
      sql.exec("DELETE FROM annual_reports");
      expect(() => rawName(TAG_NAME_BYTES + 1)).toThrow(refused);
      sql.exec(
        "INSERT INTO annual_reports (account_id, year, archetype, statuses, followers, created_at) VALUES (?, 2026, 'oracle', 0, 0, ?)",
        OWNER,
        STAMP,
      );
      expect(() => sql.exec("UPDATE annual_reports SET viewed_at = 'x'")).toThrow(refused);
      expect(() => sql.exec("UPDATE annual_reports SET top_hashtag = 'tag'")).toThrow(refused);
      expect(() => sql.exec("UPDATE annual_reports SET year = 0")).toThrow(refused);
      // A report names a local account, and goes with it.
      expect(sql.exec("SELECT \"table\", on_delete FROM pragma_foreign_key_list('annual_reports')").toArray()).toEqual([
        { table: "local_accounts", on_delete: "CASCADE" },
      ]);
      expect(sql.exec("SELECT sql FROM sqlite_master WHERE name = 'annual_reports_pending'").one().sql).toContain(
        "WHERE viewed_at IS NULL",
      );
    });
  });
});

describe("0094_quote_author_fetches", () => {
  const NAME = "0094_quote_author_fetches";
  const at = NAMES.indexOf(NAME);
  const [R, Q, O] = ["100000000000000001", "200000000000000001", "200000000000000002"];

  it("follows 0093, declared foreignKeys: 'unchanged', with the writers' constant", () => {
    expect(NAMES[at - 1]).toBe("0093_annual_reports");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    // The CHECK's upper end is QUOTE_AUTHOR_FETCHES, which quotes.ts derives from its attempts.
    expect(QUOTE_AUTHOR_FETCHES).toBe(6);
    expect(MIGRATIONS[at]?.sql).toContain(
      "CHECK (typeof(author_fetches) = 'integer' AND author_fetches BETWEEN 0 AND 6)",
    );
  });

  it("gives every stored quote 0, and holds the column to 0 through QUOTE_AUTHOR_FETCHES", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec("INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://x.test/u/1', 'u', 'x.test')", R);
      for (const id of [Q, O]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
						VALUES (?1, 'https://x.test/s/' || ?1, ?2, 'public', '2026-11-01T00:00:00.000Z')`,
          id,
          R,
        );
      }
      // Before 0094: a quote with its work under way.
      sql.exec(
        `INSERT INTO quotes (status_id, quoted_uri, state, attempts, hops, verify_after, updated_at)
					VALUES (?1, 'https://x.test/s/' || ?2, 'pending', 3, 2, 0, '2026-11-01T00:00:00.000Z')`,
        Q,
        O,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const fetches = () =>
        sql.exec<{ n: number }>("SELECT author_fetches AS n FROM quotes WHERE status_id = ?", Q).one().n;
      expect(fetches()).toBe(0);
      const set = (value: SqlStorageValue) =>
        state.storage.transactionSync(() =>
          sql.exec("UPDATE quotes SET author_fetches = ? WHERE status_id = ?", value, Q),
        );
      // Each end of the domain is kept, and text that reads as an integer is stored as one; a value past either end, or
      // not an integer, is refused.
      for (const value of [0, QUOTE_AUTHOR_FETCHES, "3"]) {
        set(value);
        expect(fetches()).toBe(Number(value));
      }
      set(QUOTE_AUTHOR_FETCHES);
      for (const value of [-1, QUOTE_AUTHOR_FETCHES + 1, null, "x", 2.5]) {
        expect(() => set(value), String(value)).toThrow(/constraint failed/);
      }
      expect(fetches()).toBe(QUOTE_AUTHOR_FETCHES);
    });
  });
});

describe("0095_notification_policy_bots", () => {
  const NAME = "0095_notification_policy_bots";
  const at = NAMES.indexOf(NAME);
  const [SAVED, UNSAVED] = ["100000000000000001", "100000000000000002"];

  it("follows 0094, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0094_quote_author_fetches");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("gives every stored policy for_bots accept, and holds the column to its three choices", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      for (const [id, name] of [
        [SAVED, "saved"],
        [UNSAVED, "unsaved"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?2, ?2, NULL)",
          id,
          name,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, ?2, X'00', X'00', 'k')",
          id,
          `${name}@x.test`,
        );
      }
      // A policy saved by the previous release, every condition chosen; the other account has none.
      sql.exec(
        `INSERT INTO notification_policies (account_id, for_not_following, for_not_followers, for_new_accounts,
					for_private_mentions, for_limited_accounts) VALUES (?, 'drop', 'filter', 'drop', 'accept', 'drop')`,
        SAVED,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      expect(sql.exec("SELECT * FROM notification_policies").toArray()).toEqual([
        expect.objectContaining({
          account_id: SAVED,
          for_not_following: "drop",
          for_not_followers: "filter",
          for_new_accounts: "drop",
          for_private_mentions: "accept",
          for_limited_accounts: "drop",
          for_bots: "accept",
        }),
      ]);
      // A new row takes the default; each choice is stored; anything else is refused by the CHECK.
      sql.exec("INSERT INTO notification_policies (account_id) VALUES (?)", UNSAVED);
      expect(sql.exec("SELECT for_bots FROM notification_policies WHERE account_id = ?", UNSAVED).one()).toEqual({
        for_bots: "accept",
      });
      for (const choice of ["filter", "drop", "accept"]) {
        sql.exec("UPDATE notification_policies SET for_bots = ? WHERE account_id = ?", choice, SAVED);
      }
      const refused = /CHECK constraint failed: for_bots IN \('accept', 'filter', 'drop'\)/;
      for (const value of ["block", "Filter", "", null, 1]) {
        expect(
          () => sql.exec("UPDATE notification_policies SET for_bots = ? WHERE account_id = ?", value, SAVED),
          String(value),
        ).toThrow(value === null ? /NOT NULL constraint failed/ : refused);
      }
      sql.exec("DELETE FROM notification_policies WHERE account_id = ?", UNSAVED);
      expect(() =>
        sql.exec("INSERT INTO notification_policies (account_id, for_bots) VALUES (?, 'block')", UNSAVED),
      ).toThrow(refused);
    });
  });
});

describe("0096_remote_handles", () => {
  const NAME = "0096_remote_handles";
  const at = NAMES.indexOf(NAME);
  const id = (n: number) => String(100000000000000000n + BigInt(n));
  // Rows in rowid order: [n, username, domain, search_text (undefined: as accountSearchText writes it)].
  const ROWS: [number, string, string | null, string | undefined][] = [
    // One handle in mixed case on one domain, a fourth on another domain, and a local row of the same username.
    [1, "alice", "d.example", undefined],
    [2, "Alice", "d.example", undefined],
    [3, "ALICE", "d.example", undefined],
    [4, "alice", "e.example", undefined],
    [5, "alice", null, undefined],
    // An imported nonconforming username, alone at its address; and one sharing an address with a search_text that is
    // not the derived one.
    [6, "not a username", "d.example", undefined],
    [7, "aLiCe", "d.example", "imported text"],
    // A reserved-form row naming its own id already.
    [8, "! " + String(100000000000000008n), "d.example", undefined],
    // The collision: '! <id11>' as row 9, then alice as 10 and Alice as 11 on one domain.
    [9, "! " + String(100000000000000011n), "c.example", undefined],
    [10, "alice", "c.example", undefined],
    [11, "Alice", "c.example", undefined],
  ];
  const seed = (sql: SqlStorage) => {
    for (const [n, username, domain, search] of ROWS) {
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, display_name, search_text, raw, fetched_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id(n),
        domain === null ? `https://kopje.test/ap/users/${username}` : `https://${domain}/actors/${n}`,
        username,
        domain,
        `Name ${n}`,
        search ?? accountSearchText(username, domain, `Name ${n}`),
        domain === null ? null : JSON.stringify({ id: `https://${domain}/actors/${n}`, preferredUsername: username }),
        domain === null ? null : "2026-01-01T00:00:00.000Z",
      );
    }
    // A sync waiting for an account the file invalidates, and one for an account it leaves.
    sql.exec("INSERT INTO collection_syncs (account_id, due_at, generation) VALUES (?, 5000, 3)", id(2));
    sql.exec("INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 7000)", id(4));
  };

  it("follows 0095, runs the refresh requests the cutover runs, and checks every reference", () => {
    expect(NAMES[at - 1]).toBe("0095_notification_policy_bots");
    expect(MIGRATIONS[at]?.sql).toContain(HANDLE_REFRESH_REQUESTS);
    // The index is recreated UNIQUE, which a file declared foreignKeys: 'unchanged' may not do.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
  });

  it("keeps each address on its oldest row, invalidates the others and asks for their refresh", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(sql);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      const rows = sql
        .exec<{ id: string; username: string; search_text: string; handle_refreshed_at: number | null }>(
          "SELECT id, username, search_text, handle_refreshed_at FROM accounts ORDER BY rowid",
        )
        .toArray();
      const invalid = (n: number) => `! ${id(n)}`;
      expect(rows.map((row) => row.username)).toEqual([
        "alice",
        invalid(2),
        invalid(3),
        "alice",
        "alice",
        "not a username",
        invalid(7),
        invalid(8),
        invalid(9),
        "alice",
        invalid(11),
      ]);
      // search_text as accountSearchText writes it for the new username, or as it was when it is not the derived one.
      expect(rows.map((row) => row.search_text)).toEqual(
        ROWS.map(([n, , domain, search], i) => search ?? accountSearchText(rows[i]!.username, domain, `Name ${n}`)),
      );
      expect(rows[6]?.search_text).toBe("imported text");
      expect(rows.every((row) => row.handle_refreshed_at === null)).toBe(true);
      // A refresh request for exactly the reserved-form remote rows, due at once; a waiting sync gains it.
      expect(
        sql.exec("SELECT account_id, due_at, generation, refresh FROM collection_syncs ORDER BY account_id").toArray(),
      ).toEqual([
        { account_id: id(2), due_at: 5000, generation: 3, refresh: 1 },
        { account_id: id(3), due_at: 0, generation: 1, refresh: 1 },
        { account_id: id(4), due_at: 7000, generation: 1, refresh: 0 },
        { account_id: id(7), due_at: 0, generation: 1, refresh: 1 },
        { account_id: id(8), due_at: 0, generation: 1, refresh: 1 },
        { account_id: id(9), due_at: 0, generation: 1, refresh: 1 },
        { account_id: id(11), due_at: 0, generation: 1, refresh: 1 },
      ]);
      // The index is UNIQUE under its name: a second remote row of an address is refused, a local one is not.
      expect(
        sql.exec("SELECT \"unique\" FROM pragma_index_list('accounts') WHERE name = 'accounts_domain_username'").one(),
      ).toEqual({ unique: 1 });
      // accounts_local_username is unchanged and again the newer of the two (pragma_index_list lists the newest first).
      expect(
        sql
          .exec(
            `SELECT name, "unique", partial FROM pragma_index_list('accounts')
						WHERE name IN ('accounts_domain_username', 'accounts_local_username')`,
          )
          .toArray(),
      ).toEqual([
        { name: "accounts_local_username", unique: 1, partial: 1 },
        { name: "accounts_domain_username", unique: 1, partial: 0 },
      ]);
      expect(() =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://e.example/x', 'ALICE', 'e.example')",
          id(20),
        ),
      ).toThrow(/UNIQUE constraint failed/);
      expect(() => sql.exec("UPDATE collection_syncs SET refresh = 2 WHERE account_id = ?", id(4))).toThrow(
        /CHECK constraint failed/,
      );
    });
  });

  it("fails on the collision when reserved-form usernames are not given their own id first", async () => {
    // The file without its first statement: row 9's '! <id11>' and row 11's invalidation share an address.
    const sql = MIGRATIONS[at]!.sql;
    const first = sql.indexOf("UPDATE accounts");
    const withoutFirst = sql.slice(0, first) + sql.slice(sql.indexOf("UPDATE accounts", first + 1));
    expect(withoutFirst).not.toBe(sql);
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      seed(state.storage.sql);
      expect(() => state.storage.transactionSync(() => state.storage.sql.exec(withoutFirst))).toThrow(
        /UNIQUE constraint failed/,
      );
      expect(state.storage.transactionSync(() => state.storage.sql.exec(sql).toArray())).toEqual([]);
    });
  });
});

describe("0097_profile_descriptions", () => {
  const NAME = "0097_profile_descriptions";
  const at = NAMES.indexOf(NAME);
  const [LOCAL, REMOTE] = ["100000000000000001", "100000000000000002"];
  const REFUSED = /accounts: profile setting past its stored bound/;
  // The file's statements, comments and blank runs left out.
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const label = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v));
  // 0xFF and continuation bytes: one character to SQLite's length, one U+FFFD each once decoded.
  const malformed = (continuations: number) => new Uint8Array(continuations + 1).fill(0x80).fill(0xff, 0, 1);

  it("follows 0096_remote_handles, declared foreignKeys: 'unchanged', with the columns and the registered triggers", () => {
    expect(NAMES[at - 1]).toBe("0096_remote_handles");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect({ limit: PROFILE_DESCRIPTION_LIMIT, bytes: PROFILE_DESCRIPTION_BYTES }).toEqual({ limit: 150, bytes: 600 });
    const columns = [
      "avatar_description TEXT NOT NULL DEFAULT ''",
      "header_description TEXT NOT NULL DEFAULT ''",
      "show_featured INTEGER NOT NULL DEFAULT 1",
      "show_media INTEGER NOT NULL DEFAULT 1",
      "show_media_replies INTEGER NOT NULL DEFAULT 1",
    ].map((column) => `ALTER TABLE accounts ADD COLUMN ${column};`);
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(
      statements(
        `${columns.join("\n\n")}\n\n${emitTriggers(["accounts_profile_settings_insert", "accounts_profile_settings_update"])}`,
      ),
    );
  });

  it("gives every stored account no description and every setting on, then holds the columns to their bound", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test')`,
        LOCAL,
        REMOTE,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@x.test', X'00', X'00', 'k')",
        LOCAL,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const stored = (id: string) =>
        sql
          .exec(
            `SELECT avatar_description, header_description, show_featured, show_media, show_media_replies
						FROM accounts WHERE id = ?`,
            id,
          )
          .one();
      for (const id of [LOCAL, REMOTE]) {
        expect(stored(id)).toEqual({
          avatar_description: "",
          header_description: "",
          show_featured: 1,
          show_media: 1,
          show_media_replies: 1,
        });
      }
      let n = 3;
      const insert = (column: string, value: SqlStorageValue, cast = false) =>
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain, ${column}) VALUES (?1, ?2, 'c' || ?1, 'remote.test', ${cast ? "CAST(?3 AS TEXT)" : "?3"})`,
          `1000000000000000${10 + n}`,
          `https://remote.test/users/c${n++}`,
          value,
        );
      const update = (column: string, value: SqlStorageValue, cast = false) =>
        sql.exec(`UPDATE accounts SET ${column} = ${cast ? "CAST(?1 AS TEXT)" : "?1"} WHERE id = ?2`, value, REMOTE);
      const read = (column: string) =>
        sql
          .exec<{ v: SqlStorageValue; t: string }>(
            `SELECT ${column} AS v, typeof(${column}) AS t FROM accounts WHERE id = ?`,
            REMOTE,
          )
          .one();
      for (const column of ["avatar_description", "header_description"]) {
        // Kept as written: the limit in four-byte characters (600 bytes), U+0001 at the limit, '' (none); and 0xFF with
        // 599 continuation bytes, and 600 lone continuation bytes, each 600 bytes and one character to SQLite's length
        // (3.54.1 counts a byte and skips the continuation bytes after it, whatever it is).
        for (const value of ["𠀀".repeat(PROFILE_DESCRIPTION_LIMIT), "\u0001".repeat(PROFILE_DESCRIPTION_LIMIT), ""]) {
          update(column, value);
          expect(read(column)).toEqual({ v: value, t: "text" });
          insert(column, value);
        }
        for (const bytes of [malformed(599), new Uint8Array(600).fill(0x80)]) {
          update(column, bytes.buffer, true);
          expect(read(column).t).toBe("text");
          expect(
            sql
              .exec(
                `SELECT length(CAST(${column} AS BLOB)) AS b, length(${column}) AS c FROM accounts WHERE id = ?`,
                REMOTE,
              )
              .one(),
          ).toEqual({ b: 600, c: 1 });
          insert(column, bytes.buffer, true);
        }
        // workerd binds a number as a REAL, which TEXT affinity stores as its text.
        update(column, 42);
        expect(read(column)).toEqual({ v: "42.0", t: "text" });
        // In order: NULL (the trigger's message, not NOT NULL's), a BLOB, past the bytes within the characters (0xFF
        // and 600 continuation bytes: one character), a NUL, past the characters, and malformed bytes past the
        // characters within the bytes ('A' and a continuation byte: two characters).
        for (const [name, value, cast] of [
          ["NULL", null, false],
          ["a BLOB", blob("a"), false],
          ["601 bytes", malformed(600).buffer, true],
          ["a NUL", "a\u0000b", false],
          ["151 characters", "a".repeat(PROFILE_DESCRIPTION_LIMIT + 1), false],
          ["152 malformed characters", new Uint8Array(152).map((_, i) => (i % 2 === 0 ? 0x41 : 0x80)).buffer, true],
        ] as [string, SqlStorageValue, boolean][]) {
          expect(() => update(column, value, cast), `${column}: ${name}`).toThrow(REFUSED);
          expect(() => insert(column, value, cast), `${column}: ${name}`).toThrow(REFUSED);
        }
        expect(read(column)).toEqual({ v: "42.0", t: "text" });
        update(column, "");
      }
      for (const column of ["show_featured", "show_media", "show_media_replies"]) {
        // Each end of the domain, and what INTEGER affinity stores as an integer: numeric text and an integral REAL.
        for (const [value, kept] of [
          [0, 0],
          [1, 1],
          ["1", 1],
          [" 1", 1],
          ["1.0", 1],
          [0.0, 0],
        ] as const) {
          update(column, value);
          expect(read(column), label(value)).toEqual({ v: kept, t: "integer" });
          insert(column, value);
        }
        for (const value of [null, 2, -1, 1.5, "yes", blob("\u0001")]) {
          expect(() => update(column, value), `${column}: ${label(value)}`).toThrow(REFUSED);
          expect(() => insert(column, value), `${column}: ${label(value)}`).toThrow(REFUSED);
        }
        expect(read(column)).toEqual({ v: 0, t: "integer" });
      }
    });
  });
});

describe("0098_card_attribution", () => {
  const NAME = "0098_card_attribution";
  const at = NAMES.indexOf(NAME);
  const [ACCOUNT, STATUS, PENDING] = ["100000000000000001", "100000000000000002", "100000000000000003"];
  const REFUSED = /status_cards: a value past its stored bound/;
  const AUTHOR = "123456789012345678";
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

  it("follows 0097, checks every reference, and writes the generator's statements and triggers", () => {
    expect(NAMES[at - 1]).toBe("0097_profile_descriptions");
    // Its triggers read main.statuses, a name the narrow dialect of foreignKeys: 'unchanged' refuses.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect(statements(sql)).toBe(
      statements(
        `${cardAttributionMigrationSql()}\n${emitTriggers(["status_cards_bounds_insert", "status_cards_bounds_update"])}`,
      ),
    );
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("keeps every row as it was with no author, then holds the author to 18 digits on an attached row", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      for (const id of [STATUS, PENDING]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.example/s/' || ?1, ?2, 'public', 'x', '2026-11-16T00:00:00.000Z')`,
          id,
          ACCOUNT,
        );
      }
      sql.exec(
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, final_url, public)
				VALUES (?, 'https://a.example/', 5, 7, 't', 9, 'https://a.example/', 1)`,
        STATUS,
      );
      sql.exec(
        "INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation) VALUES (?, 'https://a.example/', 5, 5, 7)",
        PENDING,
      );
      const before = sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT * FROM status_cards ORDER BY status_id").toArray()).toEqual(
        before.map((row) => ({ ...row, unverified_author_account_id: null })),
      );
      const author = (id: string) =>
        sql
          .exec<{ v: SqlStorageValue; t: string }>(
            "SELECT unverified_author_account_id AS v, typeof(unverified_author_account_id) AS t FROM status_cards WHERE status_id = ?",
            id,
          )
          .one();
      const set = (id: string, value: SqlStorageValue) =>
        sql.exec("UPDATE status_cards SET unverified_author_account_id = ? WHERE status_id = ?", value, id);
      // Refused in order: 17 and 19 digits (the bytes), a non-digit (the digits), 18 digits as a BLOB (the storage
      // class only), and 18 bytes with a NUL inside, whose digits before the NUL are all GLOB reads (NUL only).
      const nul = sql.exec<{ v: string }>("SELECT '12345678' || char(0) || '123456789' AS v").one().v;
      for (const value of [AUTHOR.slice(1), `${AUTHOR}9`, `${AUTHOR.slice(1)}x`, blob(AUTHOR), nul]) {
        expect(() => set(STATUS, value), JSON.stringify(value)).toThrow(REFUSED);
      }
      expect(author(STATUS)).toEqual({ v: null, t: "null" });
      // Accepted: 18 digits, and an 18-digit integer, which the column's TEXT affinity stores as those digits.
      set(STATUS, AUTHOR);
      expect(author(STATUS)).toEqual({ v: AUTHOR, t: "text" });
      sql.exec(`UPDATE status_cards SET unverified_author_account_id = ${AUTHOR} WHERE status_id = ?`, STATUS);
      expect(author(STATUS)).toEqual({ v: AUTHOR, t: "text" });
      set(STATUS, null);
      expect(author(STATUS)).toEqual({ v: null, t: "null" });
      // Never on a pending row: set on one, kept while a row returns to pending, or inserted with one.
      expect(() => set(PENDING, AUTHOR)).toThrow(REFUSED);
      set(STATUS, AUTHOR);
      expect(() =>
        sql.exec("UPDATE status_cards SET fetched_at = NULL, due_at = 5, public = 0 WHERE status_id = ?", STATUS),
      ).toThrow(REFUSED);
      sql.exec("DELETE FROM status_cards WHERE status_id = ?", PENDING);
      expect(() =>
        sql.exec(
          `INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation, unverified_author_account_id)
					VALUES (?, 'https://a.example/', 5, 5, 7, ?)`,
          PENDING,
          AUTHOR,
        ),
      ).toThrow(REFUSED);
      sql.exec(
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at, unverified_author_account_id)
				VALUES (?, 'https://a.example/', 5, 7, 't', 9, ?)`,
        PENDING,
        AUTHOR,
      );
      expect(author(PENDING)).toEqual({ v: AUTHOR, t: "text" });
    });
  });
});

describe("0099_reply_walks", () => {
  const NAME = "0099_reply_walks";
  const at = NAMES.indexOf(NAME);
  const ROOT = "100000000000000001";
  const HEX = "0123456789abcdef0123456789abcdef";
  const TOKEN = "00000000-0000-4000-8000-000000000000";
  const SAFE = String(SAFE_MS);
  const refused = /constraint failed/;

  // A context walk of ROOT, running, and a node of it.
  const seed = (sql: SqlStorage) => {
    sql.exec(
      "INSERT INTO reply_walks (status_id, kind, refresh_id, queued_at, due_at) VALUES (?, 0, ?, 0, 0)",
      ROOT,
      HEX,
    );
    sql.exec("INSERT INTO reply_walk_nodes (status_id, uri, seq) VALUES (?, 'https://r.example/s/1', 0)", ROOT);
  };

  it("follows 0098, creates two tables and five indexes, no trigger, and checks every reference", async () => {
    expect(NAMES[at - 1]).toBe("0098_card_attribution");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const schema = () =>
        sql
          .exec<{ type: string; name: string }>(
            "SELECT type, name FROM sqlite_master WHERE name LIKE 'reply_walk%' ORDER BY type, name",
          )
          .toArray();
      expect(schema()).toEqual([]);
      const triggers = sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      expect(schema()).toEqual([
        { type: "index", name: "reply_walk_nodes_parent" },
        { type: "index", name: "reply_walk_nodes_pending" },
        { type: "index", name: "reply_walks_due" },
        { type: "index", name: "reply_walks_finished" },
        { type: "index", name: "reply_walks_refresh" },
        { type: "table", name: "reply_walk_nodes" },
        { type: "table", name: "reply_walks" },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n).toBe(triggers);
      // No reference to statuses: a walk of a status the Store does not hold is stored.
      seed(sql);
      expect(sql.exec("SELECT count(*) AS n FROM reply_walk_nodes").one().n).toBe(1);
    });
  });

  it.each([
    [
      "status_id",
      ["'100000000000000002'"],
      ["'10000000000000000x'", "'1000000000000000001'", "'10000000000000001'", "NULL"],
    ],
    ["kind", ["1"], ["2", "-1", "'0'", "0.5"]],
    ["queued_at", ["0", SAFE], [`${SAFE_MS + 1}`, "-1", "1.5", "NULL"]],
    ["next_seq", ["0", "2147483647"], ["2147483648", "-1", "1.5"]],
    ["nodes", ["0", "100000"], ["100001", "-1"]],
    ["pages", ["0", "100000"], ["100001", "-1"]],
    ["result_count", ["0", "100000"], ["100001", "-1"]],
    ["handouts", ["0", "100000"], ["100001", "-1", "1.5"]],
    ["token", [`'${TOKEN}'`, "NULL"], [`'${TOKEN}0'`, "X'00'", "36"]],
  ])("holds reply_walks.%s to its domain at each end", async (column, admitted, others) => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      seed(sql);
      // The node references the walk's key.
      sql.exec("DELETE FROM reply_walk_nodes");
      // A kind 1 walk has no refresh id.
      const set = (value: string) =>
        sql.exec(
          `UPDATE reply_walks SET ${column} = ${value}${column === "kind" ? `, refresh_id = CASE WHEN ${value} = 0 THEN refresh_id END` : ""}`,
        );
      for (const value of admitted) {
        set(value);
      }
      for (const value of others) {
        expect(() => set(value), value).toThrow(refused);
      }
    });
  });

  it("holds the refresh id to 32 lowercase hex characters for a context walk only, and due_at to running walks", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      seed(sql);
      for (const value of [`'${HEX.toUpperCase()}'`, `'${HEX}0'`, `'${HEX.slice(1)}'`, `'${HEX.slice(1)}g'`, "NULL"]) {
        expect(() => sql.exec(`UPDATE reply_walks SET refresh_id = ${value}`), value).toThrow(refused);
      }
      // One id per walk.
      expect(() =>
        sql.exec(
          "INSERT INTO reply_walks (status_id, kind, refresh_id, queued_at, due_at) VALUES ('100000000000000002', 0, ?, 0, 0)",
          HEX,
        ),
      ).toThrow(/UNIQUE constraint failed/);
      // Finished: due_at NULL and finished_at set, never one without the other.
      sql.exec("UPDATE reply_walks SET due_at = NULL, finished_at = ?", SAFE);
      sql.exec("UPDATE reply_walks SET due_at = 0, finished_at = NULL");
      for (const pair of ["due_at = NULL, finished_at = NULL", "due_at = 0, finished_at = 0", "finished_at = -1"]) {
        expect(() => sql.exec(`UPDATE reply_walks SET ${pair}`), pair).toThrow(refused);
      }
    });
  });

  it("holds the awaited hand-out's number to 1 to the walk's handouts, or NULL", async () => {
    // A walk hands out at most NODE_ATTEMPTS × WALK_STATUSES + WALK_PAGES nodes a start (reply-walks.ts).
    expect(NODE_ATTEMPTS * WALK_STATUSES + WALK_PAGES).toBeLessThanOrEqual(100_000);
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      seed(sql);
      for (const pair of [
        "handouts = 0",
        "handouts = 5, handout = 5",
        "handout = 1",
        "handout = NULL",
        "handout = 5",
      ]) {
        sql.exec(`UPDATE reply_walks SET ${pair}`);
      }
      for (const pair of ["handout = 6", "handouts = 4", "handout = 0", "handout = 1.5", "handout = 'x'"]) {
        expect(() => sql.exec(`UPDATE reply_walks SET ${pair}`), pair).toThrow(refused);
      }
    });
  });

  it("holds a node's state, stage, validity, parent and fetch together, and its attempts to 0 to NODE_ATTEMPTS", async () => {
    // The CHECK's upper end is NODE_ATTEMPTS, the hand-outs of one document a walk charges (reply-walks.ts); a node's
    // skip grows by at most REPLY_READ_ENTRIES a collection document, of which a walk reads at most WALK_PAGES.
    expect(NODE_ATTEMPTS).toBe(2);
    expect(WALK_PAGES * REPLY_READ_ENTRIES).toBeLessThanOrEqual(100_000);
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      seed(sql);
      const P = "'https://r.example/s/0'";
      const F = "'https://r.example/s/1/replies'";
      for (const columns of [
        "state = 2, parent = " + P,
        "state = 0, parent = NULL, valid = 1, stage = 1, fetch = " + F,
        "stage = 2",
        "stage = 3, fetch = 'https://r.example/s/1', skip = 100000",
        "skip = 0",
        "state = 1",
        `attempts = ${NODE_ATTEMPTS}`,
        "attempts = 0, stage = 0, fetch = NULL, valid = 0",
      ]) {
        sql.exec(`UPDATE reply_walk_nodes SET ${columns}`);
      }
      for (const columns of [
        // Only a deferred node names a parent, and a deferred one names one.
        "parent = " + P,
        "state = 2",
        // A deferred node is a status that is not valid yet.
        "state = 2, parent = " + P + ", valid = 1",
        // Only a valid node's collection is read, and only a collection stage has a document to fetch.
        "stage = 1, fetch = " + F,
        "valid = 1, stage = 1",
        "fetch = " + F,
        `attempts = ${NODE_ATTEMPTS + 1}`,
        "attempts = -1",
        "stage = 4",
        "skip = 100001",
        "skip = -1",
        "skip = 1.5",
        "state = 3",
        "seq = -1",
        "seq = 2147483648",
        "uri = ''",
        `uri = 'https://r.example/' || char(0)`,
        `uri = 'https://r.example/' || hex(zeroblob(2040))`,
      ]) {
        expect(() => sql.exec(`UPDATE reply_walk_nodes SET ${columns}`), columns).toThrow(refused);
      }
      // A uri of 4096 bytes is stored.
      sql.exec(`UPDATE reply_walk_nodes SET uri = 'https://r.example/' || substr(hex(zeroblob(2040)), 1, 4078)`);
      expect(sql.exec("SELECT length(CAST(uri AS BLOB)) AS n FROM reply_walk_nodes").one().n).toBe(4096);
      // The walk's deletion takes its nodes.
      sql.exec("DELETE FROM reply_walks");
      expect(sql.exec("SELECT count(*) AS n FROM reply_walk_nodes").one().n).toBe(0);
    });
  });
});

describe("0100_poll_refresh", () => {
  const NAME = "0100_poll_refresh";
  const at = NAMES.indexOf(NAME);
  const [ACCOUNT, STATUS, OTHER] = ["100000000000000001", "100000000000000002", "100000000000000003"];
  const REVISION_REFUSED = /polls: revision past its stored bound/;
  const label = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v instanceof ArrayBuffer ? "BLOB" : v));
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

  it("follows 0099, declared foreignKeys: 'unchanged', and writes the generator's statements and triggers", () => {
    expect(NAMES[at - 1]).toBe("0099_reply_walks");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(POLL_REVISION_MAX).toBe(2 ** 53 - 1);
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(
      statements(
        `${pollRefreshMigrationSql()}\n${emitTriggers(["polls_revision_insert", "polls_revision_update", "polls_revision"])}`,
      ),
    );
  });

  it("polls.fetched_at, refresh_at and revision", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.test/users/a', 'a', 'remote.test')",
        ACCOUNT,
      );
      for (const id of [STATUS, OTHER]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.test/s/' || ?1, ?2, 'public', 'x', '2026-11-16T00:00:00.000Z')`,
          id,
          ACCOUNT,
        );
      }
      sql.exec(
        `INSERT INTO polls (status_id, options, tallies, expires_at, votes_count, voters_count)
				VALUES (?, '["a","b"]', '[1,2]', '2026-11-17T00:00:00.000Z', 3, 3)`,
        STATUS,
      );
      const before = sql.exec("SELECT * FROM polls").one();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // A carried poll was never fetched nor tried, and holds revision 0: it is due at its first signed-in read.
      expect(sql.exec("SELECT * FROM polls").one()).toEqual({
        ...before,
        fetched_at: null,
        refresh_at: null,
        revision: 0,
      });

      const read = (column: string) =>
        sql.exec(`SELECT ${column} AS v, typeof(${column}) AS t FROM polls WHERE status_id = ?`, STATUS).one();
      const update = (column: string, value: SqlStorageValue) =>
        sql.exec(`UPDATE polls SET ${column} = ? WHERE status_id = ?`, value, STATUS);
      const insert = (column: string, value: SqlStorageValue) => {
        sql.exec("DELETE FROM polls WHERE status_id = ?", OTHER);
        sql.exec(
          `INSERT INTO polls (status_id, options, tallies, ${column}) VALUES (?, '["a","b"]', '[0,0]', ?)`,
          OTHER,
          value,
        );
      };
      // The times' CHECK: NULL, 0, 2^53 - 1 and what INTEGER affinity stores as an integer are kept; -1, past 2^53 - 1,
      // a REAL that is not integral, a text and a BLOB are refused, on insert and on update.
      for (const column of ["fetched_at", "refresh_at"]) {
        for (const [value, kept] of [
          [null, null],
          [0, 0],
          [POLL_REVISION_MAX, POLL_REVISION_MAX],
          ["7", 7],
          [8.0, 8],
        ] as const) {
          update(column, value);
          expect(read(column), `${column} ${String(value)}`).toEqual({
            v: kept,
            t: kept === null ? "null" : "integer",
          });
          insert(column, value);
        }
        for (const value of [-1, 2 ** 53, 1.5, "x", blob("7")] as SqlStorageValue[]) {
          expect(() => update(column, value), `${column} ${label(value)}`).toThrow(/CHECK constraint failed/);
          expect(() => insert(column, value), `${column} ${label(value)}`).toThrow(/CHECK constraint failed/);
        }
        expect(read(column)).toEqual({ v: 8, t: "integer" });
        update(column, null);
      }
      // The revision's triggers: 0, 2^53 - 1 and integer affinity's integers kept; anything else refused, NULL included.
      for (const [value, kept] of [
        [0, 0],
        [POLL_REVISION_MAX, POLL_REVISION_MAX],
        ["7", 7],
        [8.0, 8],
      ] as const) {
        update("revision", value);
        expect(read("revision")).toEqual({ v: kept, t: "integer" });
        insert("revision", value);
      }
      for (const value of [null, -1, 2 ** 53, 1.5, "x", blob("7")] as SqlStorageValue[]) {
        expect(() => update("revision", value), label(value)).toThrow(REVISION_REFUSED);
        expect(() => insert("revision", value), label(value)).toThrow(REVISION_REFUSED);
      }

      // polls_revision: a write of any of the poll's columns moves the revision, from any stored value the maximum
      // included, to another value within the bound; a write of the others moves nothing.
      const revision = () =>
        sql.exec<{ v: number }>("SELECT revision AS v FROM polls WHERE status_id = ?", STATUS).one().v;
      const values: Record<(typeof POLL_REVISION_COLUMNS)[number], SqlStorageValue> = {
        options: '["c","d"]',
        cut_options: "[1]",
        tallies: "[4,5]",
        multiple: 1,
        expires_at: "2026-11-18T00:00:00.000Z",
        votes_count: 9,
        voters_count: null,
        ended: 1,
        generation: 1,
        removed: 1,
        fetched_at: 5,
      };
      for (const column of POLL_REVISION_COLUMNS) {
        for (const start of [0, POLL_REVISION_MAX]) {
          update("revision", start);
          update(column, values[column]);
          const moved = revision();
          expect(moved, `${column} from ${start}`).not.toBe(start);
          expect(moved).toBeGreaterThanOrEqual(0);
          expect(moved).toBeLessThanOrEqual(POLL_REVISION_MAX);
        }
      }
      update("revision", POLL_REVISION_MAX);
      for (const [column, value] of [
        ["refresh_at", 6],
        ["update_due_at", "2026-11-18T00:00:00.000Z"],
        ["stale", 1],
        ["hide_totals", 1],
      ] as const) {
        update(column, value);
        expect(revision(), column).toBe(POLL_REVISION_MAX);
      }
    });
  });
});

describe("0101_pin_refresh", () => {
  const NAME = "0101_pin_refresh";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";

  it("follows 0100, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0100_poll_refresh");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("keeps every sync row a pending row, and holds refresh to 0 and 1", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        ACCOUNT,
      );
      for (const n of ["1", "2"]) {
        sql.exec(
          `INSERT INTO collection_pins_pending (account_id, uri, pinned_at)
					VALUES (?, 'https://remote.example/users/a/statuses/' || ?, '2026-11-16T00:00:00.000Z')`,
          ACCOUNT,
          n,
        );
      }
      const before = sql.exec("SELECT * FROM collection_pins_pending ORDER BY uri").toArray();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(sql.exec("SELECT * FROM collection_pins_pending ORDER BY uri").toArray()).toEqual(
        before.map((row) => ({ ...row, refresh: 0 })),
      );
      const set = (value: SqlStorageValue) =>
        sql.exec(
          "UPDATE collection_pins_pending SET refresh = ? WHERE uri = 'https://remote.example/users/a/statuses/1'",
          value,
        );
      for (const value of [1, 0, 1]) {
        set(value);
      }
      expect(
        sql.exec("SELECT refresh, typeof(refresh) AS t FROM collection_pins_pending ORDER BY uri").toArray(),
      ).toEqual([
        { refresh: 1, t: "integer" },
        { refresh: 0, t: "integer" },
      ]);
      const refused = /CHECK constraint failed: refresh IN \(0, 1\)/;
      for (const value of [2, -1, "x", 0.5]) {
        expect(() => set(value), String(value)).toThrow(refused);
      }
      expect(() => set(null)).toThrow(/NOT NULL constraint failed/);
      expect(() =>
        sql.exec(
          `INSERT INTO collection_pins_pending (account_id, uri, pinned_at, refresh)
					VALUES (?, 'https://remote.example/users/a/statuses/3', '2026-11-16T00:00:00.000Z', 2)`,
          ACCOUNT,
        ),
      ).toThrow(refused);
    });
  });
});

describe("0102_quote_state_stream", () => {
  const NAME = "0102_quote_state_stream";
  const at = NAMES.indexOf(NAME);
  const [R, Q, O] = ["100000000000000001", "200000000000000001", "200000000000000002"];

  it("follows 0101, declared foreignKeys: 'unchanged', and adds one trigger whose listener condition is EDIT_LISTENED_SQL", async () => {
    expect(NAMES[at - 1]).toBe("0101_pin_refresh");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const triggers = () =>
        sql
          .exec<{ name: string; sql: string }>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
          )
          .toArray();
      const before = triggers().map((t) => t.name);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const added = triggers().filter((t) => !before.includes(t.name));
      expect(added.map((t) => t.name)).toEqual(["stream_quote_state"]);
      // The listener condition is journalStatusUpdate's text, read for the quoting status; the span is JOURNAL_SPAN's.
      expect(added[0]!.sql).toContain(`FROM statuses s WHERE s.id = NEW.status_id AND ${EDIT_LISTENED_SQL};`);
      expect(added[0]!.sql).toContain(
        `coalesce((SELECT max(id) FROM stream_events) - (SELECT min(id) FROM stream_events), 0) < ${JOURNAL_SPAN}`,
      );
    });
  });

  // R's status Q quotes O; `user` is a listener on `user` once `listening` is set.
  async function quoted(listening: boolean) {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      sql.exec("INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://x.test/u/1', 'u', 'x.test')", R);
      for (const id of [Q, O]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
						VALUES (?1, 'https://x.test/s/' || ?1, ?2, 'private', '2026-11-01T00:00:00.000Z')`,
          id,
          R,
        );
      }
      sql.exec(
        `INSERT INTO quotes (status_id, quoted_uri, state, updated_at)
					VALUES (?1, 'https://x.test/s/' || ?2, 'pending', '2026-11-01T00:00:00.000Z')`,
        Q,
        O,
      );
      if (listening) {
        sql.exec("INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", R);
      }
    });
    return store;
  }

  const journal = (sql: SqlStorage) =>
    sql
      .exec<{ kind: string; subject: string; created_at: string }>(
        "SELECT kind, subject, created_at FROM stream_events ORDER BY id",
      )
      .toArray();

  it("journals one edit of the quoting status, dated by the quote, for each state change while someone listens", async () => {
    await runInDurableObject(await quoted(true), (_instance, state) => {
      const sql = state.storage.sql;
      const moves = [
        ["rejected", ""],
        ["pending", ""],
        ["accepted", `, quoted_status_id = '${O}', quoted_account_id = '${R}'`],
        ["revoked", ""],
        ["deleted", ""],
      ] as const;
      for (const [i, [to, extra]] of moves.entries()) {
        sql.exec(
          `UPDATE quotes SET state = ?, updated_at = ?${extra} WHERE status_id = ?`,
          to,
          `2026-11-0${i + 2}T00:00:00.000Z`,
          Q,
        );
      }
      expect(journal(sql)).toEqual(
        moves.map((_, i) => ({ kind: "edit", subject: Q, created_at: `2026-11-0${i + 2}T00:00:00.000Z` })),
      );
    });
  });

  it("journals nothing for a write that sets the state to its own value, nor while nobody listens", async () => {
    await runInDurableObject(await quoted(true), (_instance, state) => {
      const sql = state.storage.sql;
      // The trigger's event: the state is in the SET, its value unchanged (a retry's write, a write-back to pending).
      sql.exec("UPDATE quotes SET state = 'pending', attempts = attempts + 1 WHERE status_id = ?", Q);
      sql.exec("UPDATE quotes SET state = state, approval_uri = 'https://x.test/a/1' WHERE status_id = ?", Q);
      expect(
        sql.exec<{ attempts: number; approval_uri: string }>("SELECT attempts, approval_uri FROM quotes").one(),
      ).toEqual({
        attempts: 1,
        approval_uri: "https://x.test/a/1",
      });
      expect(journal(sql)).toEqual([]);
    });
    await runInDurableObject(await quoted(false), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE quotes SET state = 'rejected' WHERE status_id = ?", Q);
      expect(sql.exec<{ state: string }>("SELECT state FROM quotes").one().state).toBe("rejected");
      expect(journal(sql)).toEqual([]);
    });
  });

  it("takes no row once the journal spans JOURNAL_SPAN ids, and one below it", async () => {
    for (const [low, taken] of [
      [1, false],
      [2, true],
    ] as const) {
      await runInDurableObject(await quoted(true), (_instance, state) => {
        const sql = state.storage.sql;
        for (const id of [low, 1 + JOURNAL_SPAN]) {
          sql.exec("INSERT INTO stream_events (id, kind, subject, created_at) VALUES (?, 'status', ?, '')", id, O);
        }
        sql.exec("UPDATE quotes SET state = 'rejected' WHERE status_id = ?", Q);
        expect(journal(sql).map((row) => row.kind)).toEqual(
          taken ? ["status", "status", "edit"] : ["status", "status"],
        );
      });
    }
  });
});

describe("0103_collections", () => {
  const NAME = "0103_collections";
  const at = NAMES.indexOf(NAME);
  const [OWNER, OTHER] = ["100000000000000001", "100000000000000002"];
  const T = "2026-11-16T00:00:00.000Z";
  const ASTRAL = "\u{1F600}";
  const id = (n: number) => String(200000000000000000n + BigInt(n));
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const TRIGGERS = [
    "collections_per_account",
    "collections_per_account_move",
    "collection_items_per_collection",
    "collection_items_per_collection_move",
    "collection_items_live",
    "collection_items_live_update",
    "reports_collection_ids_insert",
    "reports_collection_ids_update",
  ];

  // A Store at 0100 with a local owner and a remote account, and helpers inserting rows of the two tables.
  async function migrated(run: (sql: SqlStorage) => void) {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/owner', 'owner', NULL)",
        OWNER,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'o@x.test', X'00', X'00', 'k')",
        OWNER,
      );
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/a', 'a', 'remote.example')",
        OTHER,
      );
      run(sql);
    });
  }
  const insert = (sql: SqlStorage, table: string, row: Record<string, SqlStorageValue>) => {
    const keys = Object.keys(row);
    sql.exec(
      `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
      ...Object.values(row),
    );
  };
  const collection = (sql: SqlStorage, n: number, fields: Record<string, SqlStorageValue> = {}) =>
    insert(sql, "collections", {
      id: id(n),
      account_id: OWNER,
      local: 1,
      name: "n",
      sensitive: 0,
      discoverable: 1,
      created_at: T,
      updated_at: T,
      ...fields,
    });
  const item = (sql: SqlStorage, n: number, fields: Record<string, SqlStorageValue> = {}) =>
    insert(sql, "collection_items", {
      id: id(1000 + n),
      collection_id: id(1),
      object_uri: `https://remote.example/users/m${n}`,
      state: 0,
      position: 1,
      created_at: T,
      updated_at: T,
      ...fields,
    });

  it("follows 0102, checks every reference, and writes the generator's statements and triggers", () => {
    expect(NAMES[at - 1]).toBe("0102_quote_state_stream");
    // New tables: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect(statements(sql)).toBe(
      statements(
        `${collectionsMigrationSql([...TREND_LANGUAGES], { bytes: TAG_NAME_BYTES, length: MAX_TAG_LENGTH })}\n${emitTriggers(TRIGGERS)}`,
      ),
    );
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("holds a collection's columns to their bounds, by locality", async () => {
    await migrated((sql) => {
      // At the bounds: 40 and 100 four-byte characters on a local collection, 256 and 2,048 on a remote one, a
      // tag of MAX_TAG_LENGTH four-byte characters, a script-tagged locale, and a remote URI of 2,048 bytes.
      collection(sql, 1, {
        name: ASTRAL.repeat(40),
        description: ASTRAL.repeat(100),
        language: "mn-Mong",
        tag: ASTRAL.repeat(MAX_TAG_LENGTH),
      });
      collection(sql, 2, { description: "" });
      const uri = (bytes: number) => "https://remote.example/c/".padEnd(bytes, "x");
      collection(sql, 3, {
        account_id: OTHER,
        local: 0,
        name: ASTRAL.repeat(256),
        description: ASTRAL.repeat(2048),
        uri: uri(2048),
        url: uri(2048),
        total_items: 2147483647,
      });
      const refused: [string, Record<string, SqlStorageValue>, string][] = [
        ["an empty name", { name: "" }, "collection_name"],
        ["41 characters on a local one", { name: ASTRAL.repeat(41) }, "collection_name"],
        [
          "257 on a remote one",
          { account_id: OTHER, local: 0, name: "a".repeat(257), uri: uri(30) },
          "collection_name",
        ],
        ["101 characters of description", { description: "a".repeat(101) }, "collection_description"],
        ["an empty language", { language: "" }, "collection_language"],
        ["an unsupported language", { language: "xx" }, "collection_language"],
        ["a flag of 2", { sensitive: 2 }, "collection_sensitive"],
        ["an empty tag", { tag: "" }, "collection_tag"],
        ["a tag past its length", { tag: "a".repeat(MAX_TAG_LENGTH + 1) }, "collection_tag"],
        ["a URI on a local one", { uri: uri(30) }, "collection_uri"],
        ["a remote one without a URI", { account_id: OTHER, local: 0 }, "collection_uri"],
        ["a remote URI past 2,048 bytes", { account_id: OTHER, local: 0, uri: uri(2049) }, "collection_uri"],
        ["an http URI", { account_id: OTHER, local: 0, uri: "http://remote.example/c" }, "collection_uri"],
        ["total_items on a local one", { total_items: 1 }, "collection_total_items"],
        ["a 17-digit id", { id: id(9).slice(1) }, "collection_id"],
        ["a time of another form", { created_at: "2026-11-16T00:00:00Z" }, "collection_created_at"],
      ];
      for (const [what, fields, check] of refused) {
        expect(() => collection(sql, 9, fields), what).toThrow(new RegExp(`CHECK constraint failed: ${check}\\b`));
      }
      expect(sql.exec("SELECT count(*) AS n FROM collections").one().n).toBe(3);
    });
  });

  it("ties an item's columns to each other and keeps one verified authorization per member", async () => {
    await migrated((sql) => {
      collection(sql, 1);
      collection(sql, 2);
      const AUTH = "https://remote.example/auth/1";
      const refused: [string, Record<string, SqlStorageValue>, string][] = [
        ["neither an account nor an object", { object_uri: null }, "collection_item_member"],
        ["a queued check without a candidate", { check_due_at: 5 }, "collection_item_queued"],
        ["a token not queued", { check_token: "00000000-0000-4000-8000-000000000000" }, "collection_item_claimed"],
        [
          "a watched answer under a claim",
          {
            candidate_approval_uri: AUTH,
            check_due_at: 5,
            check_token: "00000000-0000-4000-8000-000000000000",
            answer_activity_id: 1,
          },
          "collection_item_watched",
        ],
        ["a verified authorization without an account", { approval_uri: AUTH }, "collection_item_approved"],
        [
          "a retraction on an accepted item",
          { account_id: OTHER, state: 1, retracted_approval_uri: AUTH },
          "collection_item_retracted",
        ],
        [
          "a retraction beside a verified authorization",
          { account_id: OTHER, approval_uri: AUTH, retracted_approval_uri: `${AUTH}x` },
          "collection_item_retracted",
        ],
        [
          "a retraction beside a candidate",
          { candidate_approval_uri: AUTH, retracted_approval_uri: `${AUTH}x` },
          "collection_item_retracted",
        ],
        ["an accepted item without an account", { state: 1 }, "collection_item_accepted"],
        ["a state of 4", { state: 4 }, "collection_item_state"],
        ["a position of 0", { position: 0 }, "collection_item_position"],
        ["six attempts", { check_attempts: 6 }, "collection_item_check_attempts"],
      ];
      for (const [what, fields, check] of refused) {
        expect(() => item(sql, 9, fields), what).toThrow(new RegExp(`CHECK constraint failed: ${check}\\b`));
      }
      // A pending item's first retraction, and a queued watch of an answer, are accepted.
      item(sql, 1, { retracted_approval_uri: AUTH });
      item(sql, 2, { candidate_approval_uri: AUTH, check_due_at: 5, answer_activity_id: 1 });
      // Two members' rows may hold one authorization; one member's two rows may not.
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.example/users/b', 'b', 'remote.example')",
        id(500),
      );
      item(sql, 3, { account_id: OTHER, state: 1, approval_uri: AUTH });
      item(sql, 4, { account_id: id(500), state: 1, approval_uri: AUTH });
      expect(() => item(sql, 5, { collection_id: id(2), account_id: OTHER, state: 1, approval_uri: AUTH })).toThrow(
        /UNIQUE constraint failed/,
      );
      // One item per member and collection, whatever its state.
      expect(() => item(sql, 6, { account_id: OTHER, state: 3 })).toThrow(/UNIQUE constraint failed/);
    });
  });

  it("refuses a 51st stored collection of one account, inserted or moved", async () => {
    await migrated((sql) => {
      for (let n = 1; n <= 50; n++) {
        collection(sql, n);
      }
      expect(() => collection(sql, 51)).toThrow(/collections: past the per-account bound/);
      collection(sql, 51, { account_id: OTHER, local: 0, uri: "https://remote.example/c/51" });
      expect(() => sql.exec("UPDATE collections SET account_id = ? WHERE id = ?", OWNER, id(51))).toThrow(
        /collections: past the per-account bound/,
      );
      // A row's other columns change freely at the bound.
      sql.exec("UPDATE collections SET name = 'm' WHERE id = ?", id(50));
      expect(sql.exec("SELECT count(*) AS n FROM collections WHERE account_id = ?", OWNER).one().n).toBe(50);
    });
  });

  it("refuses a 26th live item and a 51st stored one in a collection, inserted, revived or moved", async () => {
    await migrated((sql) => {
      collection(sql, 1);
      collection(sql, 2);
      for (let n = 1; n <= 25; n++) {
        item(sql, n);
      }
      expect(() => item(sql, 26)).toThrow(/collection_items: past the live bound/);
      for (let n = 26; n <= 50; n++) {
        item(sql, n, { state: n % 2 === 0 ? 2 : 3 });
      }
      expect(() => item(sql, 51, { state: 2 })).toThrow(/collection_items: past the per-collection bound/);
      // A retired row back to pending past 25, and a live one moved into a collection holding 25.
      expect(() => sql.exec("UPDATE collection_items SET state = 0 WHERE id = ?", id(1026))).toThrow(
        /collection_items: past the live bound/,
      );
      item(sql, 60, { collection_id: id(2) });
      expect(() => sql.exec("UPDATE collection_items SET collection_id = ? WHERE id = ?", id(1), id(1060))).toThrow(
        /collection_items: past the per-collection bound|collection_items: past the live bound/,
      );
      // A live item stays live and moves within the bound: its position and its state between pending and accepted.
      sql.exec("UPDATE collection_items SET position = 2 WHERE id = ?", id(1001));
      sql.exec("UPDATE collection_items SET state = 1, account_id = ? WHERE id = ?", OTHER, id(1001));
      // Retiring one frees a live slot.
      sql.exec("UPDATE collection_items SET state = 3 WHERE id = ?", id(1002));
      sql.exec("DELETE FROM collection_items WHERE id = ?", id(1026));
      sql.exec("UPDATE collection_items SET state = 0 WHERE id = ?", id(1027));
      const count = (where: string) =>
        sql.exec(`SELECT count(*) AS n FROM collection_items WHERE collection_id = ? AND ${where}`, id(1)).one().n;
      expect([count("state IN (0, 1)"), count("1")]).toEqual([25, 49]);
    });
  });

  it("holds reports.collection_ids to 50 ids of 18 digits", async () => {
    await migrated((sql) => {
      const ids = (count: number) => JSON.stringify(Array.from({ length: count }, (_, n) => id(n)));
      const report = (value: SqlStorageValue) =>
        sql.exec(
          "INSERT INTO reports (account_id, target_account_id, uri, created_at, collection_ids) VALUES (?, ?, ?, ?, ?)",
          OWNER,
          OTHER,
          `https://kopje.test/r/${crypto.randomUUID()}`,
          T,
          value,
        );
      report(null);
      report(ids(50));
      for (const value of [ids(51), '["1"]', "[1]", "{}", '["1"', blob("[]"), `[${JSON.stringify(id(1).slice(1))}]`]) {
        expect(() => report(value), typeof value === "string" ? value : "a blob").toThrow(
          /reports: collection_ids past its stored bound/,
        );
      }
      expect(() => sql.exec("UPDATE reports SET collection_ids = ?", ids(51))).toThrow(
        /reports: collection_ids past its stored bound/,
      );
      expect(sql.exec("SELECT count(*) AS n FROM reports").one().n).toBe(2);
    });
  });
});

describe("0104_quote_broadcast", () => {
  const NAME = "0104_quote_broadcast";
  const at = NAMES.indexOf(NAME);
  const [R, Q, O] = ["100000000000000001", "200000000000000001", "200000000000000002"];

  it("follows 0103, declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0103_collections");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(MIGRATIONS[at]?.sql).toContain("CHECK (typeof(broadcast) = 'integer' AND broadcast IN (0, 1, 2))");
  });

  it("gives every stored quote 0, and holds the column to 0, 1 or 2", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec("INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://x.test/u/1', 'u', 'x.test')", R);
      for (const id of [Q, O]) {
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at)
						VALUES (?1, 'https://x.test/s/' || ?1, ?2, 'public', '2026-11-01T00:00:00.000Z')`,
          id,
          R,
        );
      }
      // Before 0100: a quote with its work under way, which the previous release notified at the write-back.
      sql.exec(
        `INSERT INTO quotes (status_id, quoted_uri, state, attempts, hops, verify_after, updated_at)
					VALUES (?1, 'https://x.test/s/' || ?2, 'pending', 3, 2, 0, '2026-11-01T00:00:00.000Z')`,
        Q,
        O,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const flag = () =>
        sql
          .exec<{ n: SqlStorageValue; type: string }>(
            "SELECT broadcast AS n, typeof(broadcast) AS type FROM quotes WHERE status_id = ?",
            Q,
          )
          .one();
      expect(flag()).toEqual({ n: 0, type: "integer" });
      const set = (value: SqlStorageValue) =>
        state.storage.transactionSync(() => sql.exec("UPDATE quotes SET broadcast = ? WHERE status_id = ?", value, Q));
      // Each value of the domain is kept, and text that reads as an integer is stored as one; anything else is refused.
      for (const value of [0, 1, 2, "1", "01", "1.0"]) {
        set(value);
        expect(flag(), String(value)).toEqual({ n: Number(value), type: "integer" });
      }
      set(2);
      for (const value of [3, -1, 0.5, "x", "", null, new Uint8Array([1]).buffer]) {
        expect(() => set(value), value instanceof ArrayBuffer ? "a blob" : String(value)).toThrow(/constraint failed/);
      }
      expect(flag()).toEqual({ n: 2, type: "integer" });
    });
  });
});

describe("0105_media_description_bytes", () => {
  const NAME = "0105_media_description_bytes";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /media_attachments: a value past its stored bound/;
  const ACCOUNT = "100000000000000001";
  // 0xFF and `continuation` continuation bytes: one character to SQLite's length and substr, `continuation + 1`
  // U+FFFD once decoded; only an import stores such text.
  const malformedRun = (continuation: number) => {
    const bytes = new Uint8Array(continuation + 1).fill(0x80);
    bytes[0] = 0xff;
    return bytes.buffer;
  };
  const hex = (buffer: ArrayBufferLike) =>
    Array.from(new Uint8Array(buffer), (b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
  const P = mediaDescriptionSql("description");
  // Each row's description as bytes and its storage class, and P's, by id.
  const read = (sql: SqlStorage) =>
    sql
      .exec<{ id: string; kind: string; bytes: string; p_kind: string; p_bytes: string }>(
        `SELECT id, typeof(description) AS kind, hex(CAST(description AS BLOB)) AS bytes, typeof(${P}) AS p_kind,
					hex(CAST((${P}) AS BLOB)) AS p_bytes FROM media_attachments ORDER BY id`,
      )
      .toArray();
  const moved = (sql: SqlStorage) =>
    sql.exec<{ n: number }>(`SELECT count(*) AS n FROM media_attachments WHERE (${P}) IS NOT description`).one().n;
  // Inserts an unattached media row of ACCOUNT with `description`, bound as given (an ArrayBuffer as text with
  // `text`, else as a BLOB).
  const insert = (sql: SqlStorage, n: number, description: string | ArrayBuffer, text = true) =>
    sql.exec(
      `INSERT INTO media_attachments (id, account_id, type, url, description)
			VALUES (?, ?, 'image', 'https://r.test/m.png', ${text ? "CAST(? AS TEXT)" : "?"})`,
      `3${String(n).padStart(17, "0")}`,
      ACCOUNT,
      description,
    );
  const account = (sql: SqlStorage) =>
    sql.exec("INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://r.test/u', 'u', 'r.test')", ACCOUNT);

  it("follows 0104, declared foreignKeys: 'unchanged', and writes the generator's statements and the triggers", () => {
    expect(NAMES[at - 1]).toBe("0104_quote_broadcast");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    // The byte bound is four bytes a code point of MAX_MEDIA_DESCRIPTION_LENGTH (the header states both).
    expect([MAX_MEDIA_DESCRIPTION_LENGTH, MEDIA_DESCRIPTION_BYTES]).toEqual([10_000, 40_000]);
    expectGenerated(
      at,
      `${mediaDescriptionBytesMigrationSql()}\n${emitTriggers(["media_attachments_bounds_insert", "media_attachments_bounds_update"])}`,
    );
  });

  it("rewrites imported descriptions to P, keeps those at the bounds byte for byte, and leaves only fixed points", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      account(sql);
      const astral = "\u{1F600}";
      const kept: (string | ArrayBuffer)[] = [
        "",
        "a".repeat(MAX_MEDIA_DESCRIPTION_LENGTH),
        astral.repeat(MAX_MEDIA_DESCRIPTION_LENGTH),
        `a\u0000${"b".repeat(100)}`,
        // Lone surrogates as their three-byte encodings, 30,000 bytes: within both bounds, so kept.
        new Uint8Array(3 * MAX_MEDIA_DESCRIPTION_LENGTH).map((_, i) => [0xed, 0xa0, 0x80][i % 3] ?? 0).buffer,
      ];
      const imported = [malformedRun(50_000), malformedRun(999_999)];
      for (const [i, value] of [...kept, ...imported].entries()) {
        insert(sql, i + 1, value);
      }
      // A BLOB within 10,000 bytes, which 0048's projection keeps as it is.
      insert(sql, 8, malformedRun(9_999), false);
      // The seed reached the table past 0048's triggers, byte for byte.
      const before = read(sql);
      expect(before.map((row) => [row.kind, row.bytes])).toEqual([
        ...[...kept, ...imported].map((value) => [
          "text",
          typeof value === "string" ? hex(new TextEncoder().encode(value).buffer) : hex(value),
        ]),
        ["blob", hex(malformedRun(9_999))],
      ]);
      expect(moved(sql)).toBe(3);

      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // Each value is P of the value before, row by row, as bytes: the values at the bounds unchanged, the malformed
      // runs cut to MEDIA_DESCRIPTION_BYTES and the BLOB made text.
      const after = read(sql);
      expect(after.map((row) => [row.kind, row.bytes])).toEqual(before.map((row) => [row.p_kind, row.p_bytes]));
      expect(after.slice(0, kept.length)).toEqual(before.slice(0, kept.length));
      expect(after.slice(kept.length).map((row) => [row.kind, row.bytes.length / 2])).toEqual([
        ["text", MEDIA_DESCRIPTION_BYTES],
        ["text", MEDIA_DESCRIPTION_BYTES],
        ["text", 10_000],
      ]);
      expect(moved(sql)).toBe(0);
    });
  }, 120_000);

  it("refuses a description one byte past MEDIA_DESCRIPTION_BYTES that 0048 accepted, and a BLOB, and accepts one at it", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      const past = malformedRun(MEDIA_DESCRIPTION_BYTES);
      const at40k = malformedRun(MEDIA_DESCRIPTION_BYTES - 1);
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      account(sql);
      // 0048's triggers take the value past the byte bound: one character to its cut.
      insert(sql, 1, past);
      expect(sql.exec("SELECT length(CAST(description AS BLOB)) AS n FROM media_attachments").one().n).toBe(
        MEDIA_DESCRIPTION_BYTES + 1,
      );
      sql.exec("DELETE FROM media_attachments");
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // P moves it (the triggers refuse what P moves).
      expect(
        sql.exec(`SELECT (${mediaDescriptionSql("CAST(?1 AS TEXT)")}) IS NOT CAST(?1 AS TEXT) AS moved`, past).one()
          .moved,
      ).toBe(1);
      expect(() => insert(sql, 1, past)).toThrow(REFUSED);
      expect(() => insert(sql, 1, blob("alt"), false)).toThrow(REFUSED);
      insert(sql, 1, at40k);
      const id = "300000000000000001";
      expect(() =>
        sql.exec("UPDATE media_attachments SET description = CAST(? AS TEXT) WHERE id = ?", past, id),
      ).toThrow(REFUSED);
      expect(() => sql.exec("UPDATE media_attachments SET description = ? WHERE id = ?", blob("alt"), id)).toThrow(
        REFUSED,
      );
      // A writer's update that keeps the stored description (media.ts, statuses.ts: COALESCE) passes.
      sql.exec(
        "UPDATE media_attachments SET description = COALESCE(NULL, description), focus_x = 0.5 WHERE id = ?",
        id,
      );
      expect(
        sql.exec("SELECT hex(CAST(description AS BLOB)) AS h, focus_x FROM media_attachments WHERE id = ?", id).one(),
      ).toEqual({ h: hex(at40k), focus_x: 0.5 });
    });
  });
});

describe("0106_reply_walk_debts", () => {
  const NAME = "0106_reply_walk_debts";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const [ROOT, S1, S2] = ["100000000000000002", "100000000000000003", "100000000000000004"];
  const HEX = "0123456789abcdef0123456789abcdef";
  const refused = /constraint failed/;

  // Three stored statuses, and a context walk of ROOT with a node, as 0099 left them.
  const seed = (sql: SqlStorage) => {
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.test/users/a', 'a', 'remote.test')",
      ACCOUNT,
    );
    for (const id of [ROOT, S1, S2]) {
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?1, 'https://remote.test/s/' || ?1, ?2, 'public', 'x', '2026-11-16T00:00:00.000Z')`,
        id,
        ACCOUNT,
      );
    }
    sql.exec(
      "INSERT INTO reply_walks (status_id, kind, refresh_id, queued_at, due_at) VALUES (?, 0, ?, 0, 0)",
      ROOT,
      HEX,
    );
    sql.exec("INSERT INTO reply_walk_nodes (status_id, uri, seq) VALUES (?, 'https://r.example/s/1', 0)", ROOT);
  };

  it("follows 0105, creates two tables and four indexes, adds two partial indexes, no trigger, and keeps existing nodes and walks", async () => {
    expect(NAMES[at - 1]).toBe("0105_media_description_bytes");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      seed(sql);
      const schema = () =>
        sql
          .exec<{ type: string; name: string }>(
            "SELECT type, name FROM sqlite_master WHERE name LIKE 'reply_walk%' ORDER BY type, name",
          )
          .toArray();
      const before = schema();
      const triggers = sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      expect(schema().filter((row) => !before.some((b) => b.name === row.name))).toEqual([
        { type: "index", name: "reply_walk_debts_depth" },
        { type: "index", name: "reply_walk_debts_order" },
        { type: "index", name: "reply_walk_nodes_owed" },
        { type: "index", name: "reply_walk_nodes_scan" },
        { type: "table", name: "reply_walk_cursors" },
        { type: "table", name: "reply_walk_debts" },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n).toBe(triggers);
      // The existing node and walk: ordinary, not scan-due, at depth 0 with no resume page; the walk owes nothing.
      expect(sql.exec("SELECT lane, scan_due, depth, resume_page FROM reply_walk_nodes").toArray()).toEqual([
        { lane: 0, scan_due: 0, depth: 0, resume_page: null },
      ]);
      expect(
        sql
          .exec("SELECT debt_walk, debt_after_walk, debt_after_seq, debt_after_pos, debts_seen FROM reply_walks")
          .toArray(),
      ).toEqual([
        { debt_walk: null, debt_after_walk: null, debt_after_seq: null, debt_after_pos: null, debts_seen: 0 },
      ]);
    });
  });

  it.each([
    ["lane", ["1", "2", "0"], ["3", "-1", "0.5", "X'00'", "NULL"]],
    ["scan_due", ["1", "0"], ["2", "-1", "0.5", "NULL"]],
    ["depth", ["199", "0"], ["200", "-1", "1.5", "NULL"]],
    [
      "resume_page",
      ["'https://r.example/p'", `'https://r.example/' || substr(hex(zeroblob(2040)), 1, 4078)`, "NULL"],
      ["''", "'https://r.example/' || char(0)", `'https://r.example/' || hex(zeroblob(2040))`, "X'41'"],
    ],
  ])("holds reply_walk_nodes.%s to its domain at each end", async (column, admitted, others) => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      for (const value of admitted) {
        sql.exec(`UPDATE reply_walk_nodes SET ${column} = ${value}`);
      }
      for (const value of others) {
        expect(() => sql.exec(`UPDATE reply_walk_nodes SET ${column} = ${value}`), value).toThrow(refused);
      }
    });
  });

  it.each([
    ["debt_walk", ["1", "9007199254740991", "NULL"], ["0", "9007199254740992", "1.5", "X'01'"]],
    ["debt_after_walk", ["1", "9007199254740991", "NULL"], ["0", "9007199254740992", "1.5"]],
    ["debt_after_seq", ["0", "2147483647", "NULL"], ["-1", "2147483648", "0.5"]],
    ["debt_after_pos", ["0", "200", "NULL"], ["-1", "201", "0.5"]],
    ["debts_seen", ["100000", "0"], ["100001", "-1", "NULL", "0.5"]],
  ])("holds reply_walks.%s to its domain at each end", async (column, admitted, others) => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      for (const value of admitted) {
        sql.exec(`UPDATE reply_walks SET ${column} = ${value}`);
      }
      for (const value of others) {
        expect(() => sql.exec(`UPDATE reply_walks SET ${column} = ${value}`), value).toThrow(refused);
      }
    });
  });

  it("holds a cursor to a stored status and an id, and deletes it with the status", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      sql.exec("INSERT INTO reply_walk_cursors (status_id, after_id) VALUES (?, ?)", S1, S2);
      for (const value of ["'10000000000000000x'", "'1000000000000000001'", "10000000000000000", "NULL"]) {
        expect(() => sql.exec(`UPDATE reply_walk_cursors SET after_id = ${value}`), value).toThrow(refused);
      }
      expect(() => sql.exec("INSERT INTO reply_walk_cursors (status_id, after_id) VALUES (?, ?)", S1, S2)).toThrow(
        /UNIQUE constraint failed/,
      );
      sql.exec("PRAGMA foreign_keys = ON");
      expect(() =>
        sql.exec("INSERT INTO reply_walk_cursors (status_id, after_id) VALUES ('100000000000000009', ?)", S2),
      ).toThrow(/FOREIGN KEY constraint failed/);
      sql.exec("DELETE FROM statuses WHERE id = ?", S1);
      expect(sql.exec("SELECT count(*) AS n FROM reply_walk_cursors").one().n).toBe(0);
    });
  });

  it("holds a debt's kind, place, key and depth together, one a root and status and one a status and depth", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      seed(sql);
      const insert = (values: string) =>
        sql.exec(
          `INSERT INTO reply_walk_debts (root_id, status_id, kind, page, page_offset, owed_walk, owed_seq, owed_pos, depth)
					VALUES (${values})`,
        );
      // A row debt: no page, offset 0, a place in its scan's window, below the root; a collection debt: owed_pos 0, at
      // most WALK_STATUSES - 2 deep, the root itself included.
      insert(`'${ROOT}', '${S1}', 0, NULL, 0, 1, 0, 1, 1`);
      insert(`'${ROOT}', '${ROOT}', 1, NULL, 0, 1, 0, 0, 0`);
      sql.exec("DELETE FROM reply_walk_debts");
      const row = (o: Record<string, string>) => {
        const v = {
          root: `'${ROOT}'`,
          status: `'${S1}'`,
          kind: "0",
          page: "NULL",
          offset: "0",
          walk: "1",
          seq: "0",
          pos: "1",
          depth: "1",
          ...o,
        };
        return `${v.root}, ${v.status}, ${v.kind}, ${v.page}, ${v.offset}, ${v.walk}, ${v.seq}, ${v.pos}, ${v.depth}`;
      };
      const collection = { kind: "1", pos: "0" };
      const admitted = [
        row({}),
        row({ pos: "200", depth: "199" }),
        row({ walk: "9007199254740991", seq: "2147483647" }),
        row({ ...collection }),
        row({ ...collection, page: "'https://r.example/p'", offset: "100000", depth: "198" }),
        row({ ...collection, depth: "0" }),
        row({ ...collection, page: `'https://r.example/' || substr(hex(zeroblob(2040)), 1, 4078)` }),
      ];
      for (const values of admitted) {
        insert(values);
        sql.exec("DELETE FROM reply_walk_debts");
      }
      const others = [
        // A row debt with a page, an offset, owed_pos 0, or at depth 0.
        row({ page: "'https://r.example/p'" }),
        row({ offset: "1" }),
        row({ pos: "0" }),
        row({ depth: "0" }),
        // A collection debt with owed_pos above 0, or deeper than WALK_STATUSES - 2.
        row({ ...collection, pos: "1" }),
        row({ ...collection, depth: "199" }),
        // Each column past its domain.
        row({ kind: "2" }),
        row({ kind: "0.5" }),
        row({ root: "'10000000000000000x'" }),
        row({ status: "'1000000000000000001'" }),
        row({ ...collection, page: "''" }),
        row({ ...collection, page: "'https://r.example/' || char(0)" }),
        row({ ...collection, page: `'https://r.example/' || hex(zeroblob(2040))` }),
        row({ ...collection, offset: "100001" }),
        row({ ...collection, offset: "-1" }),
        row({ walk: "0" }),
        row({ walk: "9007199254740992" }),
        row({ seq: "-1" }),
        row({ seq: "2147483648" }),
        row({ pos: "201" }),
        row({ depth: "200" }),
        row({ depth: "1.5" }),
      ];
      for (const values of others) {
        expect(() => insert(values), values).toThrow(refused);
      }
      // One debt a root and status; one a status and depth, of any root; one a root and key.
      insert(row({}));
      expect(() => insert(row({ pos: "2", depth: "2" }))).toThrow(/UNIQUE constraint failed/);
      expect(() => insert(row({ root: `'${S2}'`, pos: "2" }))).toThrow(/UNIQUE constraint failed/);
      expect(() => insert(row({ status: `'${S2}'` }))).toThrow(/UNIQUE constraint failed/);
      insert(row({ root: `'${S2}'`, pos: "2", depth: "2" }));
      // The statuses' deletion takes the debts they hold or are named by.
      sql.exec("DELETE FROM statuses WHERE id = ?", S1);
      expect(sql.exec("SELECT count(*) AS n FROM reply_walk_debts").one().n).toBe(0);
    });
  });
});

describe("0107_collection_notifications", () => {
  const NAME = "0107_collection_notifications";
  const at = NAMES.indexOf(NAME);
  const [OWNER, MEMBER, SENDER] = ["100000000000000001", "100000000000000002", "100000000000000003"];
  const T = "2026-11-16T00:00:00.000Z";
  const [COLLECTION, OTHER_COLLECTION, ITEM, OTHER_ITEM] = [
    "200000000000000001",
    "200000000000000002",
    "300000000000000001",
    "300000000000000002",
  ];
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const REFUSED = /notifications: collection keys past their stored bound/;

  // A Store before the file with two local accounts, the owner's two collections each holding the member, and a
  // follow notification of each; the file applied, then `run`.
  async function upgraded(run: (sql: SqlStorage) => void) {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      for (const [account, name] of [
        [OWNER, "owner"],
        [MEMBER, "member"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/' || ?2, ?2, NULL)",
          account,
          name,
        );
        sql.exec(
          "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, ?2, X'00', X'00', 'k')",
          account,
          `${name}@x.test`,
        );
      }
      for (const [collection, item] of [
        [COLLECTION, ITEM],
        [OTHER_COLLECTION, OTHER_ITEM],
      ] as const) {
        sql.exec(
          `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
					VALUES (?1, ?2, 1, 'c', 0, 1, ?3, ?3)`,
          collection,
          OWNER,
          T,
        );
        sql.exec(
          `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
					VALUES (?1, ?2, ?3, 1, 1, ?4, ?4)`,
          item,
          collection,
          MEMBER,
          T,
        );
      }
      sql.exec("INSERT INTO notifications (account_id, type, from_account_id) VALUES (?, 'follow', ?)", MEMBER, OWNER);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      run(sql);
    });
  }
  const notification = (sql: SqlStorage, type: string, item: SqlStorageValue, collection: SqlStorageValue) =>
    sql.exec(
      `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, collection_id)
			VALUES (?, ?, ?, ?, ?)`,
      MEMBER,
      type,
      OWNER,
      item,
      collection,
    );

  it("follows 0106, checks every reference, and writes the registered triggers", () => {
    expect(NAMES[at - 1]).toBe("0106_reply_walk_debts");
    // New foreign keys: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect(statements(sql)).toContain(
      statements(emitTriggers(["notifications_collection_insert", "notifications_collection_update"])),
    );
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  // 2-T8. Fails if the insert trigger's type arms are dropped (a collection_update without its collection is written),
  // or the update trigger's (a key changed within its type is refused).
  it("keeps every row as it was and holds the collection keys to their type", async () => {
    await upgraded((sql) => {
      expect(sql.exec("SELECT type, collection_item_id, collection_id FROM notifications").toArray()).toEqual([
        { type: "follow", collection_item_id: null, collection_id: null },
      ]);
      notification(sql, "added_to_collection", ITEM, null);
      notification(sql, "collection_update", null, COLLECTION);
      for (const [type, item, collection] of [
        ["collection_update", null, null],
        ["collection_update", ITEM, COLLECTION],
        ["added_to_collection", null, null],
        ["added_to_collection", OTHER_ITEM, COLLECTION],
        ["follow", ITEM, null],
        ["mention", null, COLLECTION],
        ["added_to_collection", Number(OTHER_ITEM), null],
        ["added_to_collection", OTHER_ITEM.slice(1), null],
        ["added_to_collection", `${OTHER_ITEM.slice(1)}\u0000`, null],
        ["collection_update", null, `${OTHER_COLLECTION.slice(1)}x`],
      ] as const) {
        expect(() => notification(sql, type, item, collection), `${type} ${item} ${collection}`).toThrow(REFUSED);
      }
      expect(() => sql.exec("UPDATE notifications SET collection_id = ? WHERE type = 'follow'", COLLECTION)).toThrow(
        REFUSED,
      );
      expect(() =>
        sql.exec("UPDATE notifications SET type = 'collection_update' WHERE type = 'added_to_collection'"),
      ).toThrow(REFUSED);
      // A key changed within its type is written, where the update trigger's ELSE arm would refuse any key.
      sql.exec("UPDATE notifications SET collection_item_id = ? WHERE type = 'added_to_collection'", OTHER_ITEM);
      sql.exec("UPDATE notifications SET collection_id = ? WHERE type = 'collection_update'", OTHER_COLLECTION);
      expect(sql.exec("SELECT count(*) AS n FROM notifications").one().n).toBe(3);
    });
  });

  it("keys a notification by its item and its collection, each gone with it", async () => {
    await upgraded((sql) => {
      notification(sql, "added_to_collection", ITEM, null);
      notification(sql, "added_to_collection", OTHER_ITEM, null);
      expect(() => notification(sql, "added_to_collection", ITEM, null)).toThrow(
        /UNIQUE constraint failed: index 'notifications_natural'/,
      );
      notification(sql, "collection_update", null, COLLECTION);
      notification(sql, "collection_update", null, OTHER_COLLECTION);
      expect(() => notification(sql, "collection_update", null, COLLECTION)).toThrow(/UNIQUE constraint failed/);
      // One notification an item, and one collection_update a collection and recipient, whoever sends it: a delete of
      // an item or a collection finds at most that many.
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://remote.test/users/r', 'r', 'remote.test')",
        SENDER,
      );
      const from = (type: string, item: string | null, collection: string | null, account = MEMBER) =>
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, collection_id)
					VALUES (?, ?, ?, ?, ?)`,
          account,
          type,
          SENDER,
          item,
          collection,
        );
      expect(() => from("added_to_collection", ITEM, null)).toThrow(
        /UNIQUE constraint failed: notifications.collection_item_id\b/,
      );
      expect(() => from("collection_update", null, COLLECTION)).toThrow(
        /UNIQUE constraint failed: notifications.collection_id, notifications.account_id\b/,
      );
      from("collection_update", null, COLLECTION, OWNER);
      sql.exec("DELETE FROM notifications WHERE account_id = ? AND type = 'collection_update'", OWNER);
      sql.exec("DELETE FROM collection_items WHERE id = ?", ITEM);
      sql.exec("DELETE FROM collections WHERE id = ?", OTHER_COLLECTION);
      expect(
        sql.exec("SELECT type, collection_item_id, collection_id FROM notifications ORDER BY id").toArray(),
      ).toEqual([
        { type: "follow", collection_item_id: null, collection_id: null },
        { type: "collection_update", collection_item_id: null, collection_id: COLLECTION },
      ]);
      const plan = (query: string) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail)
          .join("\n");
      expect(plan("SELECT id FROM notifications WHERE collection_item_id = '1'")).toContain(
        "notifications_collection_item",
      );
      expect(plan("SELECT id FROM notifications WHERE collection_id = '1'")).toContain("notifications_collection");
      expect(
        plan(`SELECT id FROM notifications WHERE account_id = '1' AND type = 'mention' AND from_account_id = '2'
					AND IFNULL(status_id, '') = '3'`),
      ).toContain("notifications_natural");
    });
  });
});

describe("0108_collection_jobs", () => {
  const NAME = "0108_collection_jobs";
  const at = NAMES.indexOf(NAME);
  const ALICE = "100000000000000001";
  const refused = /constraint failed/;
  const objects = (sql: SqlStorage) =>
    sql
      .exec<{ type: string; name: string }>(
        `SELECT type, name FROM sqlite_master WHERE name LIKE 'collection_job%' OR name LIKE 'collection_reach%'
				ORDER BY type, name`,
      )
      .toArray();
  // A local account and its job 1, at the migration.
  const migrated = async (state: DurableObjectState) => {
    expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?, 'https://kopje.test/ap/users/alice', 'alice', NULL)",
      ALICE,
    );
    sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'a@example.com', X'00', X'00', 'k')",
      ALICE,
    );
    sql.exec("INSERT INTO collection_jobs (id, account_id, follow_bound, phase) VALUES (1, ?, 0, 'followers')", ALICE);
    return sql;
  };

  it("follows 0107, creates three tables and the retry indexes as job-attempts.ts writes them, checking every reference", async () => {
    expect(NAMES[at - 1]).toBe("0107_collection_notifications");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const text = MIGRATIONS[at]?.sql ?? "";
    const columns = jobAttemptColumnsSql("collection_jobs")
      .split(";\n")
      .filter((s) => s.trim() !== "")
      .map((s) => s.replace("ALTER TABLE collection_jobs ADD COLUMN ", ""));
    expect(columns).toHaveLength(2);
    for (const column of columns) {
      expect(text).toContain(column);
    }
    expect(text).toContain(jobAttemptIndexesSql(COLLECTION_JOBS));
    expect(text).toContain(`BETWEEN 1 AND ${COLLECTION_REACH_INBOX_BYTES}`);
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      expect(objects(sql)).toEqual([]);
      const triggers = sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n;
      await migrated(state);
      expect(objects(sql)).toEqual([
        { type: "index", name: "collection_jobs_failing" },
        { type: "index", name: "collection_jobs_fresh" },
        { type: "table", name: "collection_job_intents" },
        { type: "table", name: "collection_jobs" },
        { type: "table", name: "collection_reach" },
      ]);
      expect(sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").one().n).toBe(triggers);
    });
  });

  const MAX = "9223372036854775807";
  const MIN = "-9223372036854775808";
  const inbox = (bytes: number) => `'https://${"h".repeat(bytes - 8)}'`;
  it.each([
    ["collection_jobs", "follow_bound", [MIN, MAX, "NULL"], ["1.5", "'x'", "X'01'"]],
    ["collection_jobs", "phase", ["'write'", "'drop'"], ["'end'", "''", "NULL"]],
    ["collection_jobs", "follow_cursor", [MIN, MAX, "NULL"], ["1.5", "'x'", "X'01'"]],
    [
      "collection_jobs",
      "inbox_cursor",
      ["'h'", inbox(COLLECTION_REACH_INBOX_BYTES), "NULL"],
      ["''", inbox(COLLECTION_REACH_INBOX_BYTES + 1), "'a' || char(0) || 'b'", "X'68'"],
    ],
    ["collection_job_intents", "intent_id", [MIN, MAX], ["1.5", "'x'", "X'01'", "NULL"]],
    [
      "collection_reach",
      "inbox",
      ["'h'", inbox(COLLECTION_REACH_INBOX_BYTES)],
      ["''", inbox(COLLECTION_REACH_INBOX_BYTES + 1), "'a' || char(0) || 'b'", "X'68'", "NULL"],
    ],
  ])("holds %s.%s to its domain at each end", async (table, column, admitted, others) => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = await migrated(state);
      const write = (value: string) =>
        table === "collection_jobs"
          ? sql.exec(`UPDATE collection_jobs SET ${column} = ${value}`)
          : sql.exec(`INSERT OR REPLACE INTO ${table} (job_id, ${column}) VALUES (1, ${value})`);
      for (const value of admitted) {
        write(value);
      }
      const kept = sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n;
      for (const value of others) {
        expect(() => write(value), value).toThrow(refused);
      }
      expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one().n).toBe(kept);
    });
  });

  it("names an existing job from each staged row, and keeps the job while one does", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = await migrated(state);
      expect(() =>
        sql.exec("INSERT INTO collection_reach (job_id, inbox) VALUES (2, 'https://a.example/inbox')"),
      ).toThrow(/FOREIGN KEY/);
      expect(() => sql.exec("INSERT INTO collection_job_intents (job_id, intent_id) VALUES (2, 1)")).toThrow(
        /FOREIGN KEY/,
      );
      sql.exec("INSERT INTO collection_reach (job_id, inbox) VALUES (1, 'https://a.example/inbox')");
      sql.exec("INSERT OR IGNORE INTO collection_reach (job_id, inbox) VALUES (1, 'https://a.example/inbox')");
      expect(sql.exec("SELECT count(*) AS n FROM collection_reach").one().n).toBe(1);
      expect(() => sql.exec("DELETE FROM collection_jobs")).toThrow(/FOREIGN KEY/);
    });
  });
});

describe("0109_scheduled_media_cap", () => {
  const NAME = "0109_scheduled_media_cap";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /media_attachments: more media than a scheduled status may hold/;
  const OWNER = "100000000000000001";
  const TRIGGERS = ["media_attachments_scheduled_cap_insert", "media_attachments_scheduled_cap_update"];
  // The detach as removeScheduled writes it (src/domain/scheduled-statuses.ts), for the uploads past each scheduled
  // status's first MAX_STATUS_MEDIA by (position, id), attachable again after DETACHED_GRACE_MS.
  const DETACH = `UPDATE media_attachments SET scheduled_status_id = NULL, position = 0,
  gc_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${DETACHED_GRACE_MS / 86_400_000} day')
WHERE id IN (
  SELECT h.id FROM (
    SELECT m.id, row_number() OVER (PARTITION BY m.scheduled_status_id ORDER BY m.position, m.id) AS n
    FROM media_attachments m
    WHERE m.scheduled_status_id IS NOT NULL
  ) h WHERE h.n > ${MAX_STATUS_MEDIA});`;
  // The file's statements, comments left out.
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
  const scheduled = (n: number) => String(300000000000000000n + BigInt(n));
  const upload = (n: number) => String(800000000000000000n + BigInt(n));

  // OWNER, a local account, and its scheduled statuses `ids`.
  function seedOwner(sql: SqlStorage, ids: readonly string[]) {
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/owner', 'owner', NULL)",
      OWNER,
    );
    sql.exec(
      "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'o@x.test', X'00', X'00', 'k')",
      OWNER,
    );
    for (const [i, id] of ids.entries()) {
      sql.exec(
        "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, ?, '{}')",
        id,
        OWNER,
        new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString(),
      );
    }
  }

  // An upload of OWNER's, held by `held` at `position`, or unattached (attachable until a day after NOW).
  function seedUpload(sql: SqlStorage, n: number, held: string | null, position = 0) {
    sql.exec(
      `INSERT INTO media_attachments (id, account_id, scheduled_status_id, position, type, url, gc_at)
			VALUES (?, ?, ?, ?, 'image', 'https://kopje.test/files/x/full', ?)`,
      upload(n),
      OWNER,
      held,
      position,
      held === null ? new Date(NOW + 86_400_000).toISOString() : null,
    );
  }

  it("follows 0108_collection_jobs, declared foreignKeys: 'unchanged', and writes the detach and the registry's triggers", () => {
    expect(NAMES[at - 1]).toBe("0108_collection_jobs");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    // The detach's grace and cap are the writers' constants: the file's day and its four.
    expect([DETACHED_GRACE_MS, MAX_STATUS_MEDIA]).toEqual([86_400_000, 4]);
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(statements(`${DETACH}\n\n${emitTriggers(TRIGGERS)}`));
  });

  it("keeps each scheduled status's first four uploads by (position, id) and detaches the rest for a day", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      // Scheduled statuses holding 4, 40 and 400 uploads, one holding 6 whose positions tie (as an import may write
      // them), and one holding none; beside them, an unattached upload.
      const [four, forty, many, tied, none] = [1, 2, 3, 4, 5].map(scheduled) as [
        string,
        string,
        string,
        string,
        string,
      ];
      seedOwner(sql, [four, forty, many, tied, none]);
      let n = 0;
      // Inserted with positions counting down, so the first by position are the last inserted.
      for (const [id, held] of [
        [four, 4],
        [forty, 40],
        [many, 400],
      ] as const) {
        for (let i = 0; i < held; i++) {
          seedUpload(sql, ++n, id, held - 1 - i);
        }
      }
      const tiedFrom = n + 1;
      for (const position of [1, 0, 1, 0, 2, 0]) {
        seedUpload(sql, ++n, tied, position);
      }
      seedUpload(sql, ++n, null);
      const before = sql
        .exec<{ id: string; scheduled_status_id: string | null; position: number }>(
          "SELECT id, scheduled_status_id, position FROM media_attachments ORDER BY id",
        )
        .toArray();
      expect(before.filter((row) => row.scheduled_status_id !== null)).toHaveLength(4 + 40 + 400 + 6);

      const started = Date.now();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const held = (id: string) =>
        sql
          .exec<{ id: string }>(
            "SELECT id FROM media_attachments WHERE scheduled_status_id = ? ORDER BY position, id",
            id,
          )
          .toArray()
          .map((row) => row.id);
      const expected = (id: string) =>
        before
          .filter((row) => row.scheduled_status_id === id)
          .toSorted((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1))
          .slice(0, MAX_STATUS_MEDIA)
          .map((row) => row.id);
      for (const id of [four, forty, many, tied]) {
        expect(held(id), id).toEqual(expected(id));
      }
      // The ties keep their order by id: positions 0, 0, 0, 1 of the six.
      expect(held(tied)).toEqual([2, 4, 6, 1].map((i) => upload(tiedFrom - 1 + i)));
      expect(held(none)).toEqual([]);
      // Each upload past four is detached as removeScheduled detaches one: no scheduled status, position 0, and
      // attachable for DETACHED_GRACE_MS from the upgrade; the unattached upload keeps its own time.
      const detached = sql
        .exec<{ id: string; position: number; gc_at: string }>(
          `SELECT id, position, gc_at FROM media_attachments WHERE scheduled_status_id IS NULL AND id <> ? ORDER BY id`,
          upload(n),
        )
        .toArray();
      const kept = new Set([four, forty, many, tied].flatMap(expected));
      expect(detached.map((row) => row.id)).toEqual(
        before.filter((row) => row.scheduled_status_id !== null && !kept.has(row.id)).map((row) => row.id),
      );
      expect(detached).toHaveLength(36 + 396 + 2);
      for (const row of detached) {
        expect(row.position).toBe(0);
        expect(Date.parse(row.gc_at) - started - DETACHED_GRACE_MS).toBeGreaterThanOrEqual(-1_000);
        expect(Date.parse(row.gc_at) - Date.now() - DETACHED_GRACE_MS).toBeLessThanOrEqual(1_000);
      }
      expect(sql.exec("SELECT gc_at FROM media_attachments WHERE id = ?", upload(n)).one()).toEqual({
        gc_at: new Date(NOW + 86_400_000).toISOString(),
      });
      // Only fixed points are left: every scheduled status holds at most four.
      expect(
        sql
          .exec(
            `SELECT max(c) AS most FROM (SELECT count(*) AS c FROM media_attachments
							WHERE scheduled_status_id IS NOT NULL GROUP BY scheduled_status_id)`,
          )
          .one(),
      ).toEqual({ most: MAX_STATUS_MEDIA });
    });
  });

  it("refuses a fifth held upload, inserted or moved, and passes a write that keeps the four", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      const [full, three, other] = [1, 2, 3].map(scheduled) as [string, string, string];
      seedOwner(sql, [full, three, other]);
      // Below the cap, uploads are held up to it: the fourth of `full` is held, by insert and by a move.
      for (let i = 1; i <= 3; i++) {
        seedUpload(sql, i, full, i);
      }
      seedUpload(sql, 4, null);
      sql.exec("UPDATE media_attachments SET scheduled_status_id = ?, gc_at = NULL WHERE id = ?", full, upload(4));
      for (let i = 5; i <= 7; i++) {
        seedUpload(sql, i, three, i);
      }
      seedUpload(sql, 8, other);
      seedUpload(sql, 9, null);
      // At the cap: a fifth is refused, inserted held or moved from another scheduled status or from none.
      expect(() => seedUpload(sql, 10, full)).toThrow(REFUSED);
      expect(() =>
        sql.exec("UPDATE media_attachments SET scheduled_status_id = ? WHERE id = ?", full, upload(8)),
      ).toThrow(REFUSED);
      expect(() =>
        sql.exec("UPDATE media_attachments SET scheduled_status_id = ?, gc_at = NULL WHERE id = ?", full, upload(9)),
      ).toThrow(REFUSED);
      // A write that keeps each upload's scheduled status passes, a reorder of all four included, and so does a move
      // out of the full one into one holding three.
      sql.exec(
        "UPDATE media_attachments SET scheduled_status_id = scheduled_status_id, position = 10 - position WHERE scheduled_status_id = ?",
        full,
      );
      sql.exec("UPDATE media_attachments SET scheduled_status_id = ? WHERE id = ?", three, upload(1));
      sql.exec("UPDATE media_attachments SET scheduled_status_id = ? WHERE id = ?", full, upload(8));
      const counts = sql
        .exec<{ scheduled_status_id: string; n: number }>(
          `SELECT scheduled_status_id, count(*) AS n FROM media_attachments WHERE scheduled_status_id IS NOT NULL
						GROUP BY scheduled_status_id ORDER BY scheduled_status_id`,
        )
        .toArray();
      expect(counts).toEqual([
        { scheduled_status_id: full, n: 4 },
        { scheduled_status_id: three, n: 4 },
      ]);
      // Detaching passes whatever is held.
      sql.exec("UPDATE media_attachments SET scheduled_status_id = NULL WHERE scheduled_status_id = ?", full);
    });
  });

  it("reads as many rows for a held upload's insert or move, however many uploads others hold", async () => {
    // The WHEN's count, planned with the trigger's NEW values bound.
    const counted = `SELECT (${heldFullSql("?1", "?2")}) AS full`;
    const subject = scheduled(500_000);
    const reads: number[][] = [];
    for (const others of [1, 10, 100]) {
      await runInDurableObject(freshStore(), async (_instance, state) => {
        const sql = state.storage.sql;
        await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
        // Other scheduled statuses holding four each, as many on each side of the subject's id.
        const neighbours = Array.from({ length: others }, (_, i) => [scheduled(i), scheduled(900_000 + i)]).flat();
        seedOwner(sql, [subject, ...neighbours]);
        let n = 0;
        for (const id of neighbours) {
          for (let k = 0; k < MAX_STATUS_MEDIA; k++) {
            seedUpload(sql, ++n, id, k);
          }
        }
        expect(
          sql
            .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${counted}`, subject, upload(0))
            .toArray()
            .map((row) => row.detail),
        ).toContain("SEARCH media_attachments USING INDEX media_attachments_scheduled (scheduled_status_id=?)");
        // The subject holds three; its fourth is held by an insert, then moved out and back by updates, each passing
        // its trigger's WHEN, which reads the subject's held rows.
        for (let k = 0; k < 3; k++) {
          seedUpload(sql, 10_000 + k, subject, k);
        }
        const insert = sql.exec(
          `INSERT INTO media_attachments (id, account_id, scheduled_status_id, position, type, url)
					VALUES (?, ?, ?, 3, 'image', 'https://kopje.test/files/x/full')`,
          upload(10_003),
          OWNER,
          subject,
        );
        insert.toArray();
        sql.exec("UPDATE media_attachments SET scheduled_status_id = NULL WHERE id = ?", upload(10_003));
        const move = sql.exec(
          "UPDATE media_attachments SET scheduled_status_id = ? WHERE id = ?",
          subject,
          upload(10_003),
        );
        move.toArray();
        // The subject is full now: its WHEN would refuse a fifth.
        expect(sql.exec(counted, subject, upload(99_999)).one()).toEqual({ full: 1 });
        expect(
          sql.exec("SELECT count(*) AS n FROM media_attachments WHERE scheduled_status_id IS NOT NULL").one(),
        ).toEqual({ n: (2 * others + 1) * MAX_STATUS_MEDIA });
        reads.push([insert.rowsRead, move.rowsRead]);
      });
    }
    expect(reads[0]?.every((rows) => rows > 0)).toBe(true);
    expect(reads).toEqual([reads[0], reads[0], reads[0]]);
  }, 60_000);
});

describe("0110_scheduled_params", () => {
  const NAME = "0110_scheduled_params";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /scheduled_statuses: a value past its stored bound/;
  const OWNER = "100000000000000001";
  const TRIGGERS = ["scheduled_statuses_params_insert", "scheduled_statuses_params_update"];
  // The file's statements, comments left out.
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
  const insert = (sql: SqlStorage, id: string, params: SqlStorageValue) =>
    sql.exec(
      "INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params) VALUES (?, ?, '2026-12-01T00:00:00.000Z', ?)",
      id,
      OWNER,
      params,
    );
  // A JSON object of exactly `bytes` bytes.
  const sized = (bytes: number) => `{"a":"${"x".repeat(bytes - 8)}"}`;

  it("follows 0109_scheduled_media_cap, declared foreignKeys: 'unchanged', and writes the registry's triggers", () => {
    expect(NAMES[at - 1]).toBe("0109_scheduled_media_cap");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(statements(emitTriggers(TRIGGERS)));
  });

  it("keeps the rows a Store before it holds, then refuses params that are not text or hold a NUL", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/owner', 'owner', NULL)",
        OWNER,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'o@x.test', X'00', X'00', 'k')",
        OWNER,
      );
      // Before it, the CHECK of 0011 passes a NUL past the object and a BLOB of one: the witness reaches the trigger.
      const [nul, binary, plain] = ["300000000000000001", "300000000000000002", "300000000000000003"];
      insert(sql, nul, "{}\0x");
      insert(sql, binary, blob("{}"));
      insert(sql, plain, "{}");
      const stored = () =>
        sql
          .exec<{ id: string; hex: string; type: string }>(
            "SELECT id, hex(params) AS hex, typeof(params) AS type FROM scheduled_statuses ORDER BY id",
          )
          .toArray();
      const before = stored();
      expect(before).toEqual([
        { id: nul, hex: "7B7D0078", type: "text" },
        { id: binary, hex: "7B7D", type: "blob" },
        { id: plain, hex: "7B7D", type: "text" },
      ]);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // No row is rewritten: the read judges them (paramsReadSql).
      expect(stored()).toEqual(before);
      for (const [label, value] of [
        ["a NUL past the object", "{}\0x"],
        ["a NUL inside a string", '{"a":"\0"}'],
        ["a BLOB", blob("{}")],
      ] as const) {
        expect(() => insert(sql, "300000000000000009", value), label).toThrow(REFUSED);
        expect(() => sql.exec("UPDATE scheduled_statuses SET params = ? WHERE id = ?", value, plain), label).toThrow(
          REFUSED,
        );
      }
      // An object passes, at the CHECK's 128 KiB too, inserted or written over a stored one; another column's update
      // passes on a row the trigger would refuse.
      insert(sql, "300000000000000004", sized(131_072));
      sql.exec("UPDATE scheduled_statuses SET params = ? WHERE id = ?", sized(131_072), nul);
      sql.exec(
        "UPDATE scheduled_statuses SET attempts = 1, next_attempt_at = '2026-12-01T00:00:00.000Z' WHERE id = ?",
        binary,
      );
      expect(() => insert(sql, "300000000000000005", sized(131_073))).toThrow(/CHECK constraint failed/);
      expect(stored().map((row) => [row.id, row.hex.length / 2, row.type])).toEqual([
        [nul, 131_072, "text"],
        [binary, 2, "blob"],
        [plain, 2, "text"],
        ["300000000000000004", 131_072, "text"],
      ]);
    });
  });
});

describe("0111_account_urls", () => {
  const NAME = "0111_account_urls";
  const at = NAMES.indexOf(NAME);

  it("indexes remote accounts by their stored url, built over the existing rows, which it leaves as they were", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, url) VALUES
					('100000000000000001', 'https://r.example/users/a', 'a', 'r.example', 'https://r.example/@shared'),
					('100000000000000002', 'https://r.example/users/b', 'b', 'r.example', 'https://r.example/@shared'),
					('100000000000000003', 'https://r.example/users/c', 'c', 'r.example', NULL),
					('100000000000000004', 'https://kopje.test/users/d', 'd', NULL, 'https://r.example/@shared')`,
      );
      const rows = () => sql.exec("SELECT * FROM accounts ORDER BY id").toArray();
      const before = rows();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(rows()).toEqual(before);
      expect(
        sql.exec("SELECT \"unique\", partial FROM pragma_index_list('accounts') WHERE name = 'accounts_url'").toArray(),
      ).toEqual([{ unique: 0, partial: 1 }]);
      // Only the remote accounts that store a url, local ones and those without one left out.
      expect(
        sql
          .exec(
            "SELECT count(*) AS n FROM accounts INDEXED BY accounts_url WHERE domain IS NOT NULL AND url IS NOT NULL",
          )
          .one().n,
      ).toBe(2);
      const query = `SELECT id FROM accounts INDEXED BY accounts_url WHERE domain IS NOT NULL AND url = ?1 LIMIT 200`;
      expect(sql.exec(query, "https://r.example/@shared").toArray()).toEqual([
        { id: "100000000000000001" },
        { id: "100000000000000002" },
      ]);
      const plan = sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, "https://r.example/@shared")
        .toArray()
        .map((row) => row.detail);
      expect(plan).toEqual(["SEARCH accounts USING INDEX accounts_url (url=?)"]);
    });
  });
});

describe("0112_delivery_hosts", () => {
  const NAME = "0112_delivery_hosts";
  const at = NAMES.indexOf(NAME);
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const ACCOUNT = "100000000000000001";

  // A Store before the file holding `lanes` (each an SQL expression and a state) as deliveries of one activity, the
  // file applied, then `run`.
  async function upgraded(lanes: readonly [string, string][], run: (sql: SqlStorage) => void) {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://kopje.test/ap/users/a', 'a', NULL)",
        ACCOUNT,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?1, 'a@x.test', X'00', X'00', 'k')",
        ACCOUNT,
      );
      sql.exec("INSERT INTO outbound_activities (id, account_id, body, created_at) VALUES (1, ?1, '{}', 0)", ACCOUNT);
      for (const [lane, state] of lanes) {
        sql.exec(
          `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, lease_token, next_attempt_at, updated_at)
					VALUES (1, ?1, 'https://h.example/inbox', ${lane}, ?2, CASE WHEN ?2 = 'leased' THEN 't' END, 0, 0)`,
          ACCOUNT,
          state,
        );
      }
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      run(sql);
    });
  }

  it("checks every reference, and writes the registered trigger and the shared predicates as their helpers do", () => {
    // New table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const sql = MIGRATIONS[at]?.sql ?? "";
    expect(statements(sql)).toContain(statements(emitTriggers(["delivery_hosts_cap"])));
    expect(sql).toContain(`CONSTRAINT delivery_hosts_host CHECK ${deliveryHostSql("host")},`);
    expect(sql).toContain(`CHECK (drain_lane IS NULL OR ${drainCursorSql("host", "drain_lane")})`);
    expect(sql).toContain(
      `ON deliveries (${laneHostSql("lane")}, lane, id)\nWHERE state IN ('queued', 'pending') AND length(CAST(lane AS BLOB)) <= ${LANE_BYTES};`,
    );
    for (const [, pattern] of sql.matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  it("builds deliveries_host_drain over every lane a Store may hold, keying only the lanes laneOf writes", async () => {
    await upgraded(
      [
        ["'https://h.example'", "pending"],
        ["'https://h.example...:8443'", "queued"],
        ["'https://h.example'", "gave_up"],
        ["'https://h.example'", "leased"],
        ["X'68747470733a2f2f682e6578616d706c65'", "queued"],
        ["'https://h.example' || char(0)", "queued"],
        [`'https://h.example' || '${".".repeat(300)}'`, "queued"],
        ["42", "queued"],
        ["4.5", "queued"],
        ["''", "pending"],
        ["'https://H.example'", "queued"],
      ],
      (sql) => {
        const index = `deliveries INDEXED BY deliveries_host_drain
					WHERE state IN ('queued', 'pending') AND length(CAST(lane AS BLOB)) <= ${LANE_BYTES}`;
        expect(sql.exec(`SELECT count(*) AS n FROM ${index}`).one().n).toBe(8);
        expect(
          sql
            .exec(`SELECT lane, state FROM ${index} AND ${laneHostSql("lane")} = 'h.example' ORDER BY lane, id`)
            .toArray(),
        ).toEqual([
          { lane: "https://h.example", state: "pending" },
          { lane: "https://h.example...:8443", state: "queued" },
        ]);
      },
    );
  });

  it("holds each column to its domain at both ends, and the state and cursor rules", async () => {
    await upgraded([], (sql) => {
      const insert = (columns: string, values: string) =>
        sql.exec(`INSERT INTO delivery_hosts (host, ${columns}) VALUES ('h.example', ${values})`);
      const accepted = (columns: string, values: string) => {
        insert(columns, values);
        sql.exec("DELETE FROM delivery_hosts");
      };
      const refused = (columns: string, values: string, check: string) =>
        expect(() => insert(columns, values), `${columns} = ${values}`).toThrow(`CHECK constraint failed: ${check}`);
      const failing = "failure_days, last_failure_day";
      for (const days of ["-1", "8", "1.5", "'x'"]) {
        refused(failing, `${days}, 0`, "delivery_hosts_days");
      }
      accepted(failing, "7, 0");
      for (const day of ["-1", "104249992", "'x'", "0.5"]) {
        refused(failing, `1, ${day}`, "delivery_hosts_day");
      }
      accepted(failing, "1, 104249991");
      const stopped = "failure_days, unavailable_since";
      for (const since of ["-1", "9007199254740992", "'x'", "0.5"]) {
        refused(stopped, `0, ${since}`, "delivery_hosts_since");
      }
      accepted(stopped, "0, 0");
      accepted(stopped, "0, 9007199254740991");
      const draining = "failure_days, unavailable_since, drain_lane, drain_id";
      for (const id of ["-1", "'x'", "0.5"]) {
        refused(draining, `0, 0, '', ${id}`, "delivery_hosts_drain_id");
      }
      // The state: a count with its day, a row that counts or is unavailable, a cursor of both halves on an unavailable
      // host.
      refused(failing, "1, NULL", "delivery_hosts_state");
      refused(failing, "0, 0", "delivery_hosts_state");
      refused("failure_days", "0", "delivery_hosts_state");
      refused(draining, "0, 0, '', NULL", "delivery_hosts_state");
      refused(draining, "0, 0, NULL, 0", "delivery_hosts_state");
      refused("failure_days, last_failure_day, drain_lane, drain_id", "1, 0, '', 0", "delivery_hosts_state");
      // The cursor: its start, or a lane of the row's own host.
      accepted(draining, "0, 0, '', 0");
      accepted(draining, "0, 0, 'https://h.example..:8443', 57");
      for (const lane of ["'https://victim.example'", "'https://h.example.evil.test'", "'https://H.example'", "42"]) {
        refused(draining, `0, 0, ${lane}, 0`, "delivery_hosts_drain_cursor");
      }
    });
  });
});

describe("0113_featured_collection_syncs", () => {
  const NAME = "0113_featured_collection_syncs";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";

  it("follows 0112 and checks every reference", () => {
    expect(NAMES[at - 1]).toBe("0112_delivery_hosts");
    // New table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
  });

  it("adds collections_read and collections_changed at 0 to the waiting syncs, and bounds them and an owner's claims", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://r.example/users/a', 'a', 'r.example')",
        ACCOUNT,
      );
      sql.exec("INSERT INTO collection_syncs (account_id, due_at, parts_read) VALUES (?1, 0, 7)", ACCOUNT);
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql.exec("SELECT parts_read, collections_read, collections_changed FROM collection_syncs").toArray(),
      ).toEqual([{ parts_read: 7, collections_read: 0, collections_changed: 0 }]);
      sql.exec("UPDATE collection_syncs SET collections_read = 1, collections_changed = 1");
      for (const column of ["collections_read", "collections_changed"]) {
        for (const value of ["2", "-1", "0.5", "'x'"]) {
          expect(() => sql.exec(`UPDATE collection_syncs SET ${column} = ${value}`), `${column} = ${value}`).toThrow(
            /CHECK constraint failed/,
          );
        }
      }

      sql.exec("INSERT INTO collection_check_quotas (account_id, day, used) VALUES (?1, 20738, 250)", ACCOUNT);
      for (const [set, name] of [
        ["used = 251", "collection_check_quotas_used"],
        ["used = -1", "collection_check_quotas_used"],
        ["used = 1.5", "collection_check_quotas_used"],
        ["used = 'x'", "collection_check_quotas_used"],
        ["day = -1", "collection_check_quotas_day"],
        ["day = 104249991", "collection_check_quotas_day"],
        ["day = 1.5", "collection_check_quotas_day"],
      ]) {
        expect(() => sql.exec(`UPDATE collection_check_quotas SET ${set}`), set).toThrow(name);
      }
      // The last day: the start of the day after it is the latest due time collection_items.check_due_at holds.
      const DAY_MS = 86_400_000;
      const last = Math.floor(Number.MAX_SAFE_INTEGER / DAY_MS) - 1;
      expect(last).toBe(104_249_990);
      sql.exec("UPDATE collection_check_quotas SET day = ?", last);
      expect(sql.exec("SELECT day FROM collection_check_quotas").one()).toEqual({ day: last });
      // The account's deletion takes its sync and its claims with it.
      sql.exec("DELETE FROM accounts WHERE id = ?", ACCOUNT);
      expect(sql.exec("SELECT count(*) AS n FROM collection_check_quotas").one()).toEqual({ n: 0 });
      expect(sql.exec("SELECT count(*) AS n FROM collection_syncs").one()).toEqual({ n: 0 });
    });
  });
});

describe("0114_untrusted_counts", () => {
  const NAME = "0114_untrusted_counts";
  const at = NAMES.indexOf(NAME);
  const TRIGGERS = [
    "statuses_untrusted_favourites_insert",
    "statuses_untrusted_favourites_update",
    "statuses_untrusted_reblogs_insert",
    "statuses_untrusted_reblogs_update",
  ];
  const COLUMNS = ["untrusted_favourites_count", "untrusted_reblogs_count"] as const;
  const LOCAL = "100000000000000001";
  const REMOTE = "100000000000000002";
  // The file's statements, comments left out, each alone: the column lines, then the triggers a blank line apart.
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim()
      .split("\n\n")
      .flatMap((block) => (block.startsWith("ALTER TABLE") ? block.split("\n") : [block]));

  // A Store before the file with a local and a remote account and `count` statuses, half local and half remote, every
  // tenth holding its own counts as text (an import's legacy value), then `run` with the file's statements to apply.
  async function before<T>(count: number, run: (sql: SqlStorage, state: DurableObjectState) => T): Promise<T> {
    return runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?1, 'https://kopje.test/ap/users/a', 'a', NULL), (?2, 'https://r.example/users/b', 'b', 'r.example')`,
        LOCAL,
        REMOTE,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, favourites_count, reblogs_count)
				SELECT CAST(200000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/' || i, CASE i % 2 WHEN 0 THEN ?1 ELSE ?2 END,
					'public', '<p>a</p>', '2026-11-17T00:00:00.000Z', CASE WHEN i % 10 = 0 THEN 'many' ELSE i END, i % 7
				FROM n WHERE i <= ?3`,
        LOCAL,
        REMOTE,
        count,
      );
      return run(sql, state);
    });
  }

  it("follows 0113_featured_collection_syncs, declared foreignKeys: 'unchanged', and writes two columns and the registry's triggers", () => {
    expect(NAMES[at - 1]).toBe("0113_featured_collection_syncs");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(MAX_UNTRUSTED_COUNT).toBe(100_000_000);
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toEqual(
      statements(
        `${COLUMNS.map((column) => `ALTER TABLE statuses ADD COLUMN ${column} INTEGER;`).join("\n")}\n\n${emitTriggers(TRIGGERS)}`,
      ),
    );
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toHaveLength(6);
  });

  // UC-M1: adding the columns and triggers reads and writes the schema only, never a status row, so a Store of 10,000
  // statuses costs what an empty one does; every row it carries holds NULL in both.
  it("reads and writes as many rows over 10,000 statuses as over none, and carries every row with NULL counts", async () => {
    const measure = (count: number) =>
      before(count, (sql) => {
        const rows = () => sql.exec("SELECT * FROM statuses ORDER BY id").toArray();
        const kept = rows();
        let read = 0;
        let written = 0;
        for (const statement of statements(MIGRATIONS[at]?.sql ?? "")) {
          const cursor = sql.exec(statement);
          cursor.toArray();
          read += cursor.rowsRead;
          written += cursor.rowsWritten;
        }
        expect(sql.exec("SELECT count(*) AS n FROM statuses").one().n).toBe(count);
        expect(
          sql
            .exec(
              "SELECT count(*) AS n FROM statuses WHERE untrusted_favourites_count IS NOT NULL OR untrusted_reblogs_count IS NOT NULL",
            )
            .one().n,
        ).toBe(0);
        // Every other column as it was, the legacy text counts included.
        expect(rows().map(({ untrusted_favourites_count: _f, untrusted_reblogs_count: _r, ...row }) => row)).toEqual(
          kept,
        );
        return { read, written };
      });
    const empty = await measure(0);
    const large = await measure(10_000);
    // The statements ran (they read and write the schema), and the statuses changed neither figure.
    expect(empty.read).toBeGreaterThan(0);
    expect(empty.written).toBe(6);
    expect(large).toEqual(empty);
  }, 60_000);

  // UC5: the bound is on the stored type and value. INTEGER affinity stores numeric text and an integral REAL as the
  // integer before the trigger sees it, so those pass as integers; any other text, a BLOB, a fraction and every value
  // past either end is refused, on insert and on update of each column. Each value is an SQL literal, so its type is the
  // one written.
  it("refuses each value past the bound on insert and update, and keeps numeric text as the integer it stores", async () => {
    await before(1, async (sql, state) => {
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      const OWN = "200000000000000001";
      let n = 10;
      const insert = (column: string, literal: string) =>
        sql.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, published_at, ${column})
					VALUES (?1, 'https://r.example/o/' || ?1, ?2, 'public', '2026-11-17T00:00:00.000Z', ${literal})`,
          `3000000000000000${String(n++).padStart(2, "0")}`,
          REMOTE,
        );
      const update = (column: string, literal: string) =>
        sql.exec(`UPDATE statuses SET ${column} = ${literal} WHERE id = ?`, OWN);
      const stored = (column: string) =>
        sql.exec(`SELECT ${column} AS v, typeof(${column}) AS t FROM statuses WHERE id = ?`, OWN).one();
      const refused = [
        "-1",
        "-9223372036854775808",
        String(MAX_UNTRUSTED_COUNT + 1),
        `'${MAX_UNTRUSTED_COUNT + 1}'`,
        "9223372036854775807",
        "1e30",
        "1.5",
        "-0.5",
        "'abc'",
        "''",
        "'0x10'",
        "' '",
        "X'35'",
      ];
      const accepted: [string, number | null][] = [
        ["0", 0],
        [String(MAX_UNTRUSTED_COUNT), MAX_UNTRUSTED_COUNT],
        ["NULL", null],
        ["'5'", 5],
        ["' 5'", 5],
        ["'5.0'", 5],
        ["'1e3'", 1000],
        ["5.0", 5],
        [`'${MAX_UNTRUSTED_COUNT}'`, MAX_UNTRUSTED_COUNT],
      ];
      for (const column of COLUMNS) {
        const message = new RegExp(`statuses: ${column} past its stored bound`);
        update(column, "7");
        for (const literal of refused) {
          expect(() => insert(column, literal), `${column} = ${literal}`).toThrow(message);
          expect(() => update(column, literal), `${column} = ${literal}`).toThrow(message);
          // The refused update left the stored value: the trigger ran on the branch it guards.
          expect(stored(column)).toEqual({ v: 7, t: "integer" });
        }
        for (const [literal, value] of accepted) {
          insert(column, literal);
          update(column, literal);
          expect(stored(column), `${column} = ${literal}`).toEqual({
            v: value,
            t: value === null ? "null" : "integer",
          });
        }
      }
      // An update of another column passes on a row whatever its counts.
      update("untrusted_favourites_count", String(MAX_UNTRUSTED_COUNT));
      sql.exec("UPDATE statuses SET favourites_count = 'many', reblogs_count = -5 WHERE id = ?", OWN);
    });
  });
});

// 4-T8: a remote account's stored canFeature (#1589's D23), 0 on every local account.
describe("0115_feature_policies", () => {
  const NAME = "0115_feature_policies";
  const at = NAMES.indexOf(NAME);
  const REMOTE = "100000000000000001";
  const LOCAL = "100000000000000002";
  const REFUSED = /accounts: feature_policy past its stored bound/;

  it("follows 0114 and is declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0114_untrusted_counts");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
    expect(FEATURE_POLICY_MAX).toBe(2 ** 32 - 1);
  });

  it("reads 0 on the rows a pre-0115 Store holds, then bounds the policy on insert and update", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES (?1, 'https://remote.test/users/a', 'a', 'remote.test'),
					(?2, 'https://kopje.test/ap/users/b', 'b', NULL)`,
        REMOTE,
        LOCAL,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql.exec("SELECT id, feature_policy AS p, typeof(feature_policy) AS t FROM accounts ORDER BY id").toArray(),
      ).toEqual([
        { id: REMOTE, p: 0, t: "integer" },
        { id: LOCAL, p: 0, t: "integer" },
      ]);
      const update = (value: SqlStorageValue, id = REMOTE) =>
        sql.exec("UPDATE accounts SET feature_policy = ? WHERE id = ?", value, id);
      let n = 3;
      const insert = (value: SqlStorageValue, domain: string | null = "remote.test") =>
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, feature_policy) VALUES (?1, ?2, 'c' || ?3, ?4, ?5)",
          `1000000000000000${10 + n}`,
          `https://remote.test/users/c${n}`,
          n++,
          domain,
          value,
        );
      const last = () => `1000000000000000${10 + n - 1}`;
      // The extrema, Mastodon's widest bitmap (every flag in both halves), and what INTEGER affinity stores as an
      // integer: numeric text and an integral REAL.
      for (const [value, stored] of [
        [0, 0],
        [0x1f001f, 0x1f001f],
        [FEATURE_POLICY_MAX, FEATURE_POLICY_MAX],
        ["7", 7],
        [8.0, 8],
      ] as const) {
        update(value);
        expect(sql.exec("SELECT feature_policy AS p FROM accounts WHERE id = ?", REMOTE).one().p).toBe(stored);
        insert(value);
        expect(
          sql.exec("SELECT feature_policy AS p, typeof(feature_policy) AS t FROM accounts WHERE id = ?", last()).one(),
        ).toEqual({ p: stored, t: "integer" });
      }
      // In order: a text, a REAL that is not integral, a BLOB, NULL, below 0 and past 32 bits.
      for (const [name, value] of [
        ["a text", "x"],
        ["a REAL", 1.5],
        ["a BLOB", new Uint8Array([55]).buffer],
        ["NULL", null],
        ["below 0", -1],
        ["past 32 bits", 2 ** 32],
      ] as [string, SqlStorageValue][]) {
        expect(() => update(value), name).toThrow(REFUSED);
        expect(() => insert(value), name).toThrow(REFUSED);
      }
      expect(sql.exec("SELECT feature_policy AS p FROM accounts WHERE id = ?", REMOTE).one().p).toBe(8);
      // A local account holds 0 only: inserted, updated, or a remote row with a policy made local.
      expect(() => update(1, LOCAL)).toThrow(REFUSED);
      expect(() => insert(1, null)).toThrow(REFUSED);
      insert(0, null);
      expect(() => sql.exec("UPDATE accounts SET domain = NULL WHERE id = ?", REMOTE)).toThrow(REFUSED);
      expect(sql.exec("SELECT count(*) AS n FROM accounts WHERE domain IS NULL AND feature_policy <> 0").one().n).toBe(
        0,
      );
    });
  });
});

describe("media_focus_given", () => {
  const NAME = NAMES.find((name) => name.endsWith("_media_focus_given"))!;
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const REFUSED = /media_attachments: focus_given past its stored bound/;

  it("follows 0115_feature_policies and is declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0115_feature_policies");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  // Rows the upgrade carries read 0, whatever their point (an omitted focus was stored as 0,0); the stored bound then
  // holds the column to the integer 0 or 1 on insert and update.
  it("reads 0 on the rows a Store held before it, then bounds focus_given on insert and update", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/ap/users/a', 'a')", ACCOUNT);
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, focus_x, focus_y)
					VALUES ('800000000000000001', ?1, 'image', 'https://kopje.test/m/1', 0, 0),
						('800000000000000002', ?1, 'image', 'https://kopje.test/m/2', 0.5, -0.25)`,
        ACCOUNT,
      );
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(
        sql
          .exec(
            "SELECT id, focus_x AS x, focus_y AS y, focus_given AS g, typeof(focus_given) AS t FROM media_attachments",
          )
          .toArray(),
      ).toEqual([
        { id: "800000000000000001", x: 0, y: 0, g: 0, t: "integer" },
        { id: "800000000000000002", x: 0.5, y: -0.25, g: 0, t: "integer" },
      ]);
      const update = (value: SqlStorageValue) =>
        sql.exec("UPDATE media_attachments SET focus_given = ? WHERE id = '800000000000000001'", value);
      let n = 3;
      const mediaId = (i: number) => `8${String(i).padStart(17, "0")}`;
      const insert = (value: SqlStorageValue) =>
        sql.exec(
          "INSERT INTO media_attachments (id, account_id, type, url, focus_given) VALUES (?1, ?2, 'image', 'u', ?3)",
          mediaId(n++),
          ACCOUNT,
          value,
        );
      const last = () => mediaId(n - 1);
      // Both values, and what INTEGER affinity stores as an integer: numeric text and an integral REAL.
      for (const [value, stored] of [
        [1, 1],
        [0, 0],
        ["1", 1],
        [1.0, 1],
      ] as const) {
        update(value);
        expect(sql.exec("SELECT focus_given AS g FROM media_attachments WHERE id = '800000000000000001'").one().g).toBe(
          stored,
        );
        insert(value);
        expect(
          sql
            .exec("SELECT focus_given AS g, typeof(focus_given) AS t FROM media_attachments WHERE id = ?", last())
            .one(),
        ).toEqual({ g: stored, t: "integer" });
      }
      // In order: a text, a REAL that is not integral, a BLOB, NULL, below 0 and past 1.
      for (const [name, value] of [
        ["a text", "x"],
        ["a REAL", 0.5],
        ["a BLOB", new Uint8Array([49]).buffer],
        ["NULL", null],
        ["below 0", -1],
        ["past 1", 2],
      ] as [string, SqlStorageValue][]) {
        expect(() => update(value), name).toThrow(REFUSED);
        expect(() => insert(value), name).toThrow(REFUSED);
      }
      expect(sql.exec("SELECT focus_given AS g FROM media_attachments WHERE id = '800000000000000001'").one().g).toBe(
        1,
      );
    });
  });
});

describe("0117_retraction_counts", () => {
  const NAME = "0117_retraction_counts";
  const at = NAMES.indexOf(NAME);
  const ACTOR = "https://a.example/users/a";

  it("follows 0116_media_focus_given and is declared foreignKeys: 'unchanged'", () => {
    expect(NAMES[at - 1]).toBe("0116_media_focus_given");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  // The upgrade's window: the Store's statistics were taken before the index existed, while the table held one actor.
  it("indexes the retractions by actor and expiry over the rows it carries, which the cap's count reads", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      const seed = (actor: string, count: number, expires: number) =>
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
					SELECT ?1, ?1 || '/' || ?3 || '/' || i, ?3 FROM n`,
          actor,
          count,
          expires,
        );
      seed(ACTOR, 200, NOW + RETRACTION_TTL_MS);
      sql.exec("ANALYZE");
      const rows = () => sql.exec("SELECT * FROM inbound_retractions ORDER BY actor_uri, target_uri").toArray();
      const before = rows();
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(rows()).toEqual(before);
      expect(
        sql
          .exec(
            `SELECT "unique", partial FROM pragma_index_list('inbound_retractions')
							WHERE name = 'inbound_retractions_actor_expires'`,
          )
          .toArray(),
      ).toEqual([{ unique: 0, partial: 0 }]);
      expect(
        sql.exec("SELECT name FROM pragma_index_info('inbound_retractions_actor_expires') ORDER BY seqno").toArray(),
      ).toEqual([{ name: "actor_uri" }, { name: "expires_at" }]);
      // The sweep's walk in expiry order stays.
      expect(
        sql.exec("SELECT name FROM pragma_index_info('inbound_retractions_expires') ORDER BY seqno").toArray(),
      ).toEqual([{ name: "expires_at" }]);
      expect(sql.exec("SELECT idx FROM sqlite_stat1 WHERE tbl = 'inbound_retractions' ORDER BY idx").toArray()).toEqual(
        [{ idx: "inbound_retractions" }, { idx: "inbound_retractions_expires" }],
      );
      seed("https://b.example/users/b", 100_000, NOW + RETRACTION_TTL_MS);
      seed(ACTOR, 1_000, NOW - 1);
      const counts: { plan: string[]; rows: number }[] = [];
      const counting = {
        exec: (query: string, ...params: SqlStorageValue[]) => {
          const cursor = sql.exec(query, ...params);
          if (!query.includes("count(*)")) {
            return cursor;
          }
          const plan = sql
            .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
            .toArray()
            .map((row) => row.detail)
            .filter((detail) => detail.includes("inbound_retractions"));
          const entry = { plan, rows: 0 };
          counts.push(entry);
          return watchedCursor(cursor, () => (entry.rows = cursor.rowsRead));
        },
      } as unknown as SqlStorage;
      expect(canRetract(new Db(counting), ACTOR, [`${ACTOR}/statuses/1`], NOW)).toBe(true);
      expect(counts).toEqual([
        {
          plan: [
            "SEARCH inbound_retractions USING COVERING INDEX inbound_retractions_actor_expires (actor_uri=? AND expires_at>?)",
          ],
          // The actor's 200 live entries and the read that finds their end.
          rows: 201,
        },
      ]);
    });
  });
});

describe("0120_tagged_collections", () => {
  const NAME = "0120_tagged_collections";
  const at = NAMES.indexOf(NAME);
  const T = "2026-11-19T00:00:00.000Z";
  const [OWNER, AUTHOR] = ["100000000000000001", "100000000000000002"];
  const collection = (n: number) => String(200000000000000000n + BigInt(n));
  const status = (n: number) => String(300000000000000000n + BigInt(n));
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const TRIGGERS = [
    "status_collections_per_status",
    "status_collections_per_status_move",
    "status_collections_per_collection",
    "status_collections_per_collection_move",
  ];
  const SCHEMA = `CREATE TABLE status_collections (
  status_id TEXT NOT NULL REFERENCES statuses (id) ON DELETE CASCADE,
  collection_id TEXT NOT NULL REFERENCES collections (id) ON DELETE CASCADE,
  PRIMARY KEY (status_id, collection_id)
) WITHOUT ROWID;

CREATE INDEX status_collections_collection ON status_collections (collection_id, status_id);

CREATE INDEX collections_url ON collections (url, uri) WHERE local = 0 AND url IS NOT NULL;`;

  it("follows 0119, checks every reference, and writes the table, its indexes and emitTriggers' triggers", () => {
    expect(NAMES[at - 1]).toBe("0119_answer_retractions");
    // A new table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(statements(`${SCHEMA}\n\n${emitTriggers(TRIGGERS)}`));
    // 0103's count triggers keep their exclusion of the moved row; status_collections, without an id, has none.
    expect(STORED_TRIGGERS.get("collections_per_account_move")).toContain("AND id <> OLD.id");
    expect(STORED_TRIGGERS.get("collection_items_per_collection_move")).toContain("AND id <> OLD.id");
    for (const name of TRIGGERS) {
      expect(STORED_TRIGGERS.get(name)).not.toContain(" id ");
    }
  });

  // A Store at 0120 with an owner of 6 collections and an author of 110 statuses.
  async function migrated(run: (sql: SqlStorage) => void) {
    await runInDurableObject(newStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain) VALUES
					(?1, 'https://remote.example/users/o', 'o', 'remote.example'),
					(?2, 'https://remote.example/users/a', 'a', 'remote.example')`,
        OWNER,
        AUTHOR,
      );
      for (let n = 1; n <= 6; n++) {
        sql.exec(
          `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
					VALUES (?, ?, 0, 'c', 0, 1, ?, ?, ?)`,
          collection(n),
          OWNER,
          `https://remote.example/collections/${n}`,
          T,
          T,
        );
      }
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 110)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				SELECT CAST(300000000000000000 + i AS TEXT), 'https://remote.example/s/' || i, ?1, 'public', '', ?2 FROM n`,
        AUTHOR,
        T,
      );
      run(sql);
    });
  }
  const tag = (sql: SqlStorage, s: number, c: number) =>
    sql.exec("INSERT INTO status_collections (status_id, collection_id) VALUES (?, ?)", status(s), collection(c));
  const held = (sql: SqlStorage, column: "status_id" | "collection_id", value: string) =>
    sql.exec<{ n: number }>(`SELECT count(*) AS n FROM status_collections WHERE ${column} = ?`, value).one().n;
  const PER_STATUS = "status_collections: past the per-status bound";
  const PER_COLLECTION = "status_collections: past the per-collection bound";

  it("holds a status to MAX_TAGGED_COLLECTIONS references, on an insert and on a move to it", async () => {
    await migrated((sql) => {
      for (const c of [1, 2, 3, 4]) {
        tag(sql, 1, c);
      }
      expect(() => tag(sql, 1, 5)).toThrow(PER_STATUS);
      // A move to a status holding 3 succeeds, to its fourth; the next is refused.
      for (const c of [1, 2, 3]) {
        tag(sql, 2, c);
      }
      tag(sql, 3, 4);
      tag(sql, 4, 5);
      sql.exec("UPDATE status_collections SET status_id = ?1 WHERE status_id = ?2", status(2), status(3));
      expect(held(sql, "status_id", status(2))).toBe(4);
      expect(() =>
        sql.exec("UPDATE status_collections SET status_id = ?1 WHERE status_id = ?2", status(2), status(4)),
      ).toThrow(PER_STATUS);
      // At saturation, writing a full status's key unchanged moves nothing and passes (the move's guard).
      sql.exec("UPDATE status_collections SET status_id = status_id WHERE status_id = ?", status(1));
      expect(held(sql, "status_id", status(1))).toBe(4);
    });
  });

  it("holds a collection to MAX_TAGGING_STATUSES references, on an insert and on a move to it", async () => {
    await migrated((sql) => {
      for (let s = 1; s <= 99; s++) {
        tag(sql, s, 6);
      }
      tag(sql, 100, 1);
      tag(sql, 101, 2);
      // A move to a collection holding 99 succeeds, to its 100th; the next, and a 101st insert, are refused.
      sql.exec("UPDATE status_collections SET collection_id = ?1 WHERE status_id = ?2", collection(6), status(100));
      expect(held(sql, "collection_id", collection(6))).toBe(100);
      expect(() =>
        sql.exec("UPDATE status_collections SET collection_id = ?1 WHERE status_id = ?2", collection(6), status(101)),
      ).toThrow(PER_COLLECTION);
      expect(() => tag(sql, 102, 6)).toThrow(PER_COLLECTION);
      sql.exec("UPDATE status_collections SET collection_id = collection_id WHERE collection_id = ?", collection(6));
      expect(held(sql, "collection_id", collection(6))).toBe(100);
    });
  });

  it("indexes the remote collections by url, then uri", async () => {
    await migrated((sql) => {
      expect(
        sql
          .exec(`SELECT "unique", partial FROM pragma_index_list('collections') WHERE name = 'collections_url'`)
          .toArray(),
      ).toEqual([{ unique: 0, partial: 1 }]);
      expect(sql.exec("SELECT name FROM pragma_index_info('collections_url') ORDER BY seqno").toArray()).toEqual([
        { name: "url" },
        { name: "uri" },
      ]);
    });
  });
});

describe("0121_media_processing", () => {
  const NAME = "0121_media_processing";
  const at = NAMES.indexOf(NAME);
  const ACCOUNT = "100000000000000001";
  const MEDIA = "100000000000000002";
  const T = "2026-11-25T00:00:00.000Z";
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.replace(/\s+/g, " ").trim())
      .filter((statement) => statement !== "");

  it("follows 0120 and only creates its two tables and their indexes (P26)", () => {
    expect(NAMES[at - 1]).toBe("0120_tagged_collections");
    // A new table: the upgrade checks every reference of the Store.
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const all = statements(MIGRATIONS[at]?.sql ?? "");
    expect(all).toHaveLength(8);
    for (const statement of all) {
      expect(statement).toMatch(
        /^CREATE (TABLE (media_processing|media_av_slots) \(|INDEX media_(processing|av_slots)_\w+ ON (media_processing|media_av_slots) )/,
      );
    }
  });

  it("leaves every other object and every row of the Store as it was", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/users/a', 'a')", ACCOUNT);
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at)
				VALUES (?, ?, 'image', '', ?, 0, ?, ?)`,
        MEDIA,
        ACCOUNT,
        "t".repeat(43),
        T,
        T,
      );
      const objects = () =>
        sql
          .exec<{ name: string; sql: string | null }>(
            "SELECT name, sql FROM sqlite_master WHERE tbl_name NOT IN ('media_processing', 'media_av_slots') AND name NOT LIKE '_cf_%' ORDER BY name",
          )
          .toArray();
      const rows = () => sql.exec("SELECT * FROM media_attachments").toArray();
      const before = { objects: objects(), rows: rows() };
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect({ objects: objects(), rows: rows() }).toEqual(before);
      expect(sql.exec("SELECT count(*) AS n FROM media_processing").one().n).toBe(0);
      expect(sql.exec("SELECT count(*) AS n FROM media_av_slots").one().n).toBe(0);
    });
  });

  it("holds each state to its columns, and cascades the processing row, not the slot, with its attachment", async () => {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true });
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/users/a', 'a')", ACCOUNT);
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at, created_at)
				VALUES (?, ?, 'video', '', ?, 0, ?, ?)`,
        MEDIA,
        ACCOUNT,
        "t".repeat(43),
        T,
        T,
      );
      const row = (columns: string, values: SqlStorageValue[]) => () =>
        sql.exec(
          `INSERT INTO media_processing (media_id, ${columns}) VALUES (?${", ?".repeat(values.length)})`,
          MEDIA,
          ...values,
        );
      // Refused: staging with a queue time; pending without its dispatch; failed without its cause; a cause outside
      // the list; running without a start; an input past AV_UPLOAD_LIMIT.
      for (const refused of [
        row("state, staged_at, staged_until, queued_at", ["staging", 1, 2, 1]),
        row("state, staged_at, staged_until, queued_at, deadline_at, input_bytes", ["pending", 1, 2, 1, 3, 1]),
        row("state, staged_at, staged_until, queued_at, deadline_at, input_bytes", ["failed", 1, 2, 1, 3, 1]),
        row("state, staged_at, staged_until, queued_at, deadline_at, input_bytes, failure", [
          "failed",
          1,
          2,
          1,
          3,
          1,
          "other",
        ]),
        row("state, staged_at, staged_until, queued_at, deadline_at, input_bytes", ["running", 1, 2, 1, 3, 1]),
        row("state, staged_at, staged_until, queued_at, dispatched_at, deadline_at, input_bytes", [
          "pending",
          1,
          2,
          1,
          1,
          3,
          94_371_841,
        ]),
      ]) {
        expect(refused).toThrow(/CHECK constraint failed/);
      }
      row("state, staged_at, staged_until, queued_at, dispatched_at, deadline_at, input_bytes", [
        "pending",
        1,
        2,
        1,
        1,
        3,
        94_371_840,
      ])();
      expect(() =>
        sql.exec(
          "INSERT INTO media_av_slots (media_id, phase, held_until, granted_at) VALUES (?, 'staging', 3, 2)",
          MEDIA,
        ),
      ).toThrow(/CHECK constraint failed/);
      sql.exec(
        "INSERT INTO media_av_slots (media_id, phase, held_until, teardown_id) VALUES (?, 'processing', 3, 'td')",
        MEDIA,
      );
      sql.exec("DELETE FROM media_attachments WHERE id = ?", MEDIA);
      expect(sql.exec("SELECT count(*) AS n FROM media_processing").one().n).toBe(0);
      expect(sql.exec("SELECT media_id FROM media_av_slots").toArray()).toEqual([{ media_id: MEDIA }]);
    });
  });
});

describe("0122_remote_media_stills", () => {
  const NAME = "0122_remote_media_stills";
  const at = NAMES.indexOf(NAME);
  const SLOT_REFUSED = /remote_media: a value past its stored bound/;
  const STILL_REFUSED = /remote_media_stills: a value past its stored bound/;
  const TOKEN = "t".repeat(43);
  const ATTEMPT = "0123456789abcdef".repeat(2);
  const BLURHASH = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
  const statements = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const TRIGGERS = [
    "remote_media_bounds_insert",
    "remote_media_bounds_update",
    "remote_media_stills_bounds_insert",
    "remote_media_stills_bounds_update",
  ];
  const SCHEMA = `CREATE TABLE remote_media_stills (
  token TEXT NOT NULL PRIMARY KEY REFERENCES remote_media_objects (token) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('queued', 'stored')),
  claims INTEGER NOT NULL CHECK (typeof(claims) = 'integer' AND claims BETWEEN 0 AND 3),
  due_at INTEGER CHECK (due_at IS NULL OR (typeof(due_at) = 'integer' AND due_at >= 0)),
  claimed_at INTEGER CHECK (claimed_at IS NULL OR (typeof(claimed_at) = 'integer' AND claimed_at >= 0)),
  attempt TEXT CHECK (attempt IS NULL
    OR (typeof(attempt) = 'text' AND length(CAST(attempt AS BLOB)) = 32 AND instr(CAST(attempt AS BLOB), x'00') = 0
      AND attempt NOT GLOB '*[^0-9a-f]*')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('retry', 'park')),
  still_charge INTEGER NOT NULL CHECK (typeof(still_charge) = 'integer' AND still_charge BETWEEN 0 AND 2097152),
  CHECK ((claims = 0) = (claimed_at IS NULL)),
  CHECK ((attempt IS NULL) = (claimed_at IS NULL)),
  CHECK (outcome IS NULL OR attempt IS NOT NULL),
  CHECK (state <> 'stored' OR (due_at IS NULL AND claims >= 1 AND outcome IS NULL AND still_charge >= 1)),
  CHECK (state <> 'queued' OR outcome IS NULL OR still_charge = 0)
) WITHOUT ROWID;

CREATE INDEX remote_media_stills_due ON remote_media_stills (due_at) WHERE due_at IS NOT NULL;

ALTER TABLE remote_media ADD COLUMN still_key TEXT;
ALTER TABLE remote_media ADD COLUMN still_blurhash TEXT;

DROP TRIGGER remote_media_bounds_insert;
DROP TRIGGER remote_media_bounds_update;`;

  it("follows 0121, checks every reference, and writes the table, its columns and emitTriggers' triggers (P26)", () => {
    expect(NAMES[at - 1]).toBe("0121_media_processing");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    expect(statements(MIGRATIONS[at]?.sql ?? "")).toBe(statements(`${SCHEMA}\n\n${emitTriggers(TRIGGERS)}`));
    for (const [, pattern] of (MIGRATIONS[at]?.sql ?? "").matchAll(/GLOB\s+'([^']*)'/g)) {
      expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    }
  });

  // A Store at 0121 with a remote attachment whose file is cached (a slot, its stored object), then upgraded.
  async function upgraded(run: (sql: SqlStorage) => void) {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain) VALUES ('100000000000000001', 'https://r.example/u', 'u', 'r.example')",
      );
      sql.exec(
        `INSERT INTO remote_media (id, kind, owner_id, account_id, url, host, category, lane, generation, enqueued_at,
					token, ext, still_ext, stored_at)
				VALUES (1, 'attachment', '100000000000000002', '100000000000000001', 'https://r.example/v.mp4', 'r.example',
					'video', 1, 0, 1, ?1, 'mp4', NULL, 2)`,
        TOKEN,
      );
      sql.exec(
        `INSERT INTO remote_media_objects (token, slot_id, state, charge, kind, content_type, hosts, claimed_at, stored_at)
				VALUES (?1, 1, 'stored', 1000, 'attachment', 'video/mp4', '["r.example"]', 1, 2)`,
        TOKEN,
      );
      const objects = () =>
        sql
          .exec<{ name: string; sql: string | null }>(
            `SELECT name, sql FROM sqlite_master WHERE tbl_name NOT IN ('remote_media_stills', 'remote_media')
						AND name NOT LIKE '_cf_%' ORDER BY name`,
          )
          .toArray();
      const rows = () => ({
        slots: sql.exec("SELECT * FROM remote_media").toArray(),
        objects: sql.exec("SELECT * FROM remote_media_objects").toArray(),
      });
      const before = { objects: objects(), rows: rows() };
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      // Every other object and row as it was; the new columns NULL on the existing slot.
      expect(objects()).toEqual(before.objects);
      expect(rows().objects).toEqual(before.rows.objects);
      expect(rows().slots).toEqual(before.rows.slots.map((r) => ({ ...r, still_key: null, still_blurhash: null })));
      expect(sql.exec("SELECT count(*) AS n FROM remote_media_stills").one().n).toBe(0);
      run(sql);
    });
  }

  it("bounds a named still on the slot through the recreated triggers, and writes through them", async () => {
    await upgraded((sql) => {
      const set =
        (columns: string, ...values: SqlStorageValue[]) =>
        () =>
          sql.exec(`UPDATE remote_media SET ${columns} WHERE id = 1`, ...values);
      // The recreated insert trigger: the slot inserted again, refused with a still_key and no still_ext or a blurhash
      // with no still_key, and accepted with the whole still.
      const slot = sql.exec("SELECT * FROM remote_media WHERE id = 1").one();
      sql.exec("DELETE FROM remote_media WHERE id = 1");
      const insert = (over: Record<string, SqlStorageValue>) => () => {
        const row = { ...slot, ...over };
        const columns = Object.keys(row);
        sql.exec(
          `INSERT INTO remote_media (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
      };
      expect(insert({ still_ext: null, still_key: `s${ATTEMPT}` })).toThrow(SLOT_REFUSED);
      expect(insert({ still_ext: "webp", still_blurhash: BLURHASH })).toThrow(SLOT_REFUSED);
      insert({ still_ext: "webp", still_key: `s${ATTEMPT}`, still_blurhash: BLURHASH })();
      sql.exec("DELETE FROM remote_media WHERE id = 1");
      insert({})();
      // Refused: a still_key not s and 32 lowercase hex digits; a still_key without a still_ext; a blurhash without a
      // still_key or past its bound.
      for (const refused of [
        set("still_ext = 'webp', still_key = ?", `s${ATTEMPT.slice(1)}`),
        set("still_ext = 'webp', still_key = ?", `s${ATTEMPT}0`),
        set("still_ext = 'webp', still_key = ?", `s${ATTEMPT.toUpperCase()}`),
        set("still_ext = 'webp', still_key = ?", `x${ATTEMPT}`),
        set("still_ext = 'webp', still_key = ?", 1),
        set("still_key = ?", `s${ATTEMPT}`),
        set("still_ext = 'webp', still_blurhash = ?", BLURHASH),
        set("still_ext = 'webp', still_key = ?, still_blurhash = ?", `s${ATTEMPT}`, "short"),
        set("still_ext = 'webp', still_key = ?, still_blurhash = ?", `s${ATTEMPT}`, `${BLURHASH}\u0000`),
      ]) {
        expect(refused).toThrow(SLOT_REFUSED);
      }
      set("still_ext = 'webp', still_key = ?, still_blurhash = ?", `s${ATTEMPT}`, BLURHASH)();
      // An existing column through the recreated update trigger.
      set("generation = generation + 1")();
      set(
        "token = NULL, ext = NULL, still_ext = NULL, still_key = NULL, still_blurhash = NULL, stored_at = NULL, due_at = 5",
      )();
      expect(sql.exec("SELECT generation, still_key FROM remote_media WHERE id = 1").one()).toEqual({
        generation: 1,
        still_key: null,
      });
    });
  });

  it("refuses a still key and an attempt of the right length with an embedded NUL, inserted or updated", async () => {
    await upgraded((sql) => {
      const key = `s${"a".repeat(30)}\u0000Z`;
      const attempt = `${"a".repeat(30)}\u0000Z`;
      // The slot: updated, then inserted again.
      expect(() => sql.exec("UPDATE remote_media SET still_ext = 'webp', still_key = ? WHERE id = 1", key)).toThrow(
        SLOT_REFUSED,
      );
      const slot = sql.exec("SELECT * FROM remote_media WHERE id = 1").one();
      sql.exec("DELETE FROM remote_media WHERE id = 1");
      const row = { ...slot, still_ext: "webp", still_key: key };
      const columns = Object.keys(row);
      expect(() =>
        sql.exec(
          `INSERT INTO remote_media (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(row),
        ),
      ).toThrow(SLOT_REFUSED);
      // The still: inserted, then updated.
      const still = (value: string) =>
        sql.exec(
          `INSERT INTO remote_media_stills (token, state, claims, claimed_at, attempt, still_charge)
						VALUES (?, 'stored', 1, 2, ?, 1)`,
          TOKEN,
          value,
        );
      expect(() => still(attempt)).toThrow(/CHECK constraint failed|remote_media_stills/);
      still(ATTEMPT);
      expect(() => sql.exec("UPDATE remote_media_stills SET attempt = ? WHERE token = ?", attempt, TOKEN)).toThrow(
        /CHECK constraint failed|remote_media_stills/,
      );
    });
  });

  it("holds each column of a still and each state to its columns, and cascades it with its object", async () => {
    await upgraded((sql) => {
      const insert = (row: Record<string, SqlStorageValue>) => () => {
        const all = { token: TOKEN, state: "queued", claims: 0, still_charge: 0, ...row };
        const columns = Object.keys(all);
        sql.exec(
          `INSERT INTO remote_media_stills (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          ...Object.values(all),
        );
        sql.exec("DELETE FROM remote_media_stills");
      };
      const claimed = { claims: 1, claimed_at: 1, attempt: ATTEMPT };
      for (const refused of [
        insert({ state: "doomed" }),
        insert({ claims: 4, claimed_at: 1, attempt: ATTEMPT }),
        insert({ claims: 1 }),
        insert({ claimed_at: 1 }),
        insert({ ...claimed, attempt: ATTEMPT.toUpperCase() }),
        insert({ ...claimed, attempt: ATTEMPT.slice(1) }),
        insert({ ...claimed, outcome: "other" }),
        insert({ outcome: "retry" }),
        insert({ ...claimed, still_charge: 2097153 }),
        insert({ ...claimed, still_charge: 1.5 }),
        insert({ ...claimed, outcome: "retry", still_charge: 1 }),
        insert({ ...claimed, state: "stored", still_charge: 0 }),
        insert({ ...claimed, state: "stored", still_charge: 1, due_at: 3 }),
        insert({ ...claimed, state: "stored", still_charge: 1, outcome: "park" }),
        insert({ token: "u".repeat(43) }),
      ]) {
        expect(refused).toThrow(/CHECK constraint failed|FOREIGN KEY constraint failed|remote_media_stills/);
      }
      // The bound trigger's own refusals (a value of another storage class).
      expect(insert({ ...claimed, due_at: 1.5 })).toThrow(STILL_REFUSED);
      insert({ ...claimed, state: "stored", still_charge: 2097152 })();
      insert({ ...claimed, outcome: "park" })();
      insert({ due_at: 5 })();
      sql.exec(
        "INSERT INTO remote_media_stills (token, state, claims, still_charge, due_at) VALUES (?, 'queued', 0, 0, 5)",
        TOKEN,
      );
      sql.exec("DELETE FROM remote_media_objects WHERE token = ?", TOKEN);
      expect(sql.exec("SELECT count(*) AS n FROM remote_media_stills").one().n).toBe(0);
    });
  });
});

describe("0123_media_thumbnails", () => {
  const NAME = "0123_media_thumbnails";
  const at = NAMES.indexOf(NAME);
  const REFUSED = /media_attachments: an invalid thumbnail link/;
  const A = "100000000000000001";
  const B = "100000000000000002";
  const PARENT = "200000000000000001";
  const IMAGE = "200000000000000002";
  const REMOTE = "200000000000000003";
  const OTHERS = "200000000000000004";
  const CHILD = "200000000000000010";
  const SECOND = "200000000000000011";
  const GONE = "200000000000000099";
  const T = "2026-11-26T00:00:00.000Z";
  const EPOCH = "1970-01-01T00:00:00.000Z";
  const token = (c: string) => c.repeat(43);

  it("follows 0122, and checks every reference: it adds a unique key to an existing table", () => {
    expect(NAMES[at - 1]).toBe("0122_remote_media_stills");
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
  });

  // A Store at 0122 with a local video, a local image, a remote video and another account's video, then upgraded.
  async function upgraded(run: (sql: SqlStorage) => void) {
    await runInDurableObject(freshStore(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/users/a', 'a')", A);
      sql.exec("INSERT INTO accounts (id, uri, username) VALUES (?, 'https://kopje.test/users/b', 'b')", B);
      const media = (id: string, account: string, type: string, file: string | null) =>
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, created_at)
					VALUES (?, ?, ?, ?, ?, 1, ?)`,
          id,
          account,
          type,
          `https://kopje.test/files/${id}`,
          file,
          T,
        );
      media(PARENT, A, "video", token("p"));
      media(IMAGE, A, "image", token("i"));
      media(REMOTE, A, "video", null);
      media(OTHERS, B, "video", token("o"));
      const objects = () =>
        sql
          .exec<{ name: string; sql: string | null }>(
            `SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'media_attachments_thumbnail%'
						AND name <> 'media_attachments' AND name NOT LIKE '_cf_%' ORDER BY name`,
          )
          .toArray();
      const rows = () => sql.exec("SELECT * FROM media_attachments ORDER BY id").toArray();
      const before = { objects: objects(), rows: rows() };
      expect(await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)))).toMatchObject({ ok: true, applied: [NAME] });
      expect(objects()).toEqual(before.objects);
      expect(rows()).toEqual(before.rows.map((row) => ({ ...row, thumbnail_of: null })));
      run(sql);
    });
  }

  const CHILD_ROW: Record<string, SqlStorageValue> = {
    id: CHILD,
    account_id: A,
    type: "image",
    url: "https://kopje.test/files/child",
    file_token: token("c"),
    processed: 1,
    status_id: null,
    scheduled_status_id: null,
    gc_at: null,
    created_at: T,
    thumbnail_of: PARENT,
  };
  const insert = (sql: SqlStorage, over: Record<string, SqlStorageValue>) => () => {
    const row = { ...CHILD_ROW, ...over };
    const columns = Object.keys(row);
    sql.exec(
      `INSERT INTO media_attachments (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ...Object.values(row),
    );
  };

  it("refuses an insert of a child that is not an unattached, completed image of its own, and seeks no parent", async () => {
    await upgraded((sql) => {
      for (const over of [
        { status_id: "300000000000000001" },
        { scheduled_status_id: "300000000000000001" },
        { type: "video" },
        { thumbnail_of: CHILD },
        { processed: 0 },
        { url: "" },
        { file_token: null },
        { thumbnail_of: "2000000000000000010" },
        { thumbnail_of: "20000000000000000a" },
        { thumbnail_of: 200000000000000000 },
      ]) {
        expect(insert(sql, over), JSON.stringify(over)).toThrow(REFUSED);
      }
      expect(sql.exec("SELECT count(*) AS n FROM media_attachments").one().n).toBe(4);
      // The insert seeks no parent: an import may insert a child before its parent, or a retired child of none.
      insert(sql, { thumbnail_of: GONE })();
      insert(sql, { id: SECOND, file_token: token("d"), thumbnail_of: GONE, gc_at: T, url: "" })();
      expect(sql.exec("SELECT count(*) AS n FROM media_attachments WHERE thumbnail_of = ?", GONE).one().n).toBe(2);
    });
  });

  it("refuses an update that breaks a link or makes a child current under a parent it may not have", async () => {
    await upgraded((sql) => {
      insert(sql, {})();
      const set =
        (columns: string, ...values: SqlStorageValue[]) =>
        () =>
          sql.exec(`UPDATE media_attachments SET ${columns} WHERE id = ?`, ...values, CHILD);
      for (const [name, refused] of [
        ["status", set("status_id = '300000000000000001'")],
        ["scheduled", set("scheduled_status_id = '300000000000000001'")],
        ["type", set("type = 'video'")],
        ["self", set("thumbnail_of = id")],
        ["processed", set("processed = 0")],
        ["url", set("url = ''")],
        ["file_token", set("file_token = NULL")],
        ["account", set("account_id = ?", B)],
        ["others", set("thumbnail_of = ?", OTHERS)],
        ["remote", set("thumbnail_of = ?", REMOTE)],
        ["image", set("thumbnail_of = ?", IMAGE)],
        ["missing", set("thumbnail_of = ?", GONE)],
      ] as const) {
        expect(refused, name).toThrow(REFUSED);
      }
      // A second current child of the parent: the unique index.
      expect(insert(sql, { id: SECOND, file_token: token("d") })).toThrow(
        /UNIQUE constraint failed: media_attachments.thumbnail_of/,
      );
      // Retired, its parent gone: allowed while retired; refused when made current, or given its parent's id (no row
      // holds that id, so no primary key refuses it).
      set("gc_at = ?, url = '', thumbnail_of = ?", T, GONE)();
      set("processed = 1")();
      expect(set("gc_at = NULL, url = 'https://kopje.test/files/child'")).toThrow(REFUSED);
      expect(set("id = thumbnail_of")).toThrow(REFUSED);
      // Doomed (gc_at the epoch): allowed; then current again under its parent.
      set("gc_at = ?", EPOCH)();
      set("thumbnail_of = ?, gc_at = NULL, url = 'https://kopje.test/files/child'", PARENT)();
      // An unrelated column, and a row with no link at all.
      set("description = 'd'")();
      sql.exec("UPDATE media_attachments SET type = 'audio' WHERE id = ?", REMOTE);
      // gc_at alone: a retired child of no parent that kept its url (an insert's shape the guard admits), made current
      // by its gc_at only.
      insert(sql, { id: SECOND, file_token: token("d"), thumbnail_of: GONE, gc_at: T })();
      expect(() => sql.exec("UPDATE media_attachments SET gc_at = NULL WHERE id = ?", SECOND)).toThrow(REFUSED);
    });
  });

  // RES-7 (T11): the trigger bodies' reads, as statements of their own: the delete trigger's UPDATE seeks the parent's
  // current child through media_attachments_thumbnail, the UPDATE guard the parent by its key.
  it("seeks the current child and the parent by their keys in the trigger bodies", async () => {
    await upgraded((sql) => {
      expect(
        explainPlan(
          sql,
          "UPDATE media_attachments SET gc_at = '1970-01-01T00:00:00.000Z', url = '' WHERE thumbnail_of = ? AND gc_at IS NULL",
          PARENT,
        ),
      ).toBe("SEARCH media_attachments USING INDEX media_attachments_thumbnail (thumbnail_of=?)");
      expect(
        explainPlan(
          sql,
          `SELECT 1 FROM media_attachments p WHERE p.id = ? AND p.account_id = ? AND p.file_token IS NOT NULL
						AND p.type IN ('video', 'audio')`,
          PARENT,
          A,
        ),
      ).toBe("SEARCH p USING INDEX sqlite_autoindex_media_attachments_1 (id=?)");
    });
  });

  it("dooms the current child when its parent row is deleted, and only it", async () => {
    await upgraded((sql) => {
      insert(sql, {})();
      insert(sql, { id: SECOND, file_token: token("d"), gc_at: T, url: "", preview_url: "p" })();
      sql.exec("DELETE FROM media_attachments WHERE id = ?", PARENT);
      expect(
        sql.exec("SELECT id, gc_at, url FROM media_attachments WHERE thumbnail_of = ? ORDER BY id", PARENT).toArray(),
      ).toEqual([
        { id: CHILD, gc_at: EPOCH, url: "" },
        { id: SECOND, gc_at: T, url: "" },
      ]);
    });
  });
});

describe("0125_account_move_pending", () => {
  const NAME = "0125_account_move_pending";
  const at = NAMES.indexOf(NAME);
  const A = "100000000000000001";
  const B = "100000000000000002";
  const LOCAL = "100000000000000003";
  const REFUSED = /accounts: move_pending past its stored bound/;

  it("gives every row 0, then bounds the bit to 0 or 1, and 1 to a remote row without a move", async () => {
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, moved_to_account_id) VALUES
					(?1, 'https://remote.test/users/a', 'a', 'remote.test', NULL),
					(?2, 'https://remote.test/users/b', 'b', 'remote.test', ?1),
					(?3, 'https://kopje.test/ap/users/c', 'c', NULL, NULL)`,
        A,
        B,
        LOCAL,
      );
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(sql.exec("SELECT id, move_pending FROM accounts ORDER BY id").toArray()).toEqual([
        { id: A, move_pending: 0 },
        { id: B, move_pending: 0 },
        { id: LOCAL, move_pending: 0 },
      ]);
      const update = (set: string, id: string, ...params: SqlStorageValue[]) =>
        sql.exec(`UPDATE accounts SET ${set} WHERE id = ?`, ...params, id);
      // A remote row without a move takes 1, and goes back to 0.
      update("move_pending = 1", A);
      update("move_pending = 0", A);
      update("move_pending = 1", A);
      // In order: the storage class (INTEGER affinity keeps a non-numeric text as text), a value past 1, a local row,
      // a row with a move; then the other watched columns: a pending row neither takes a move nor becomes local.
      const refused: [string, string, string, ...SqlStorageValue[]][] = [
        ["a text", "move_pending = ?", B, "x"],
        ["a BLOB", "move_pending = ?", B, new Uint8Array([1]).buffer],
        ["a real", "move_pending = ?", B, 0.5],
        ["2", "move_pending = 2", B],
        ["-1", "move_pending = -1", B],
        ["on a local row", "move_pending = 1", LOCAL],
        ["beside a move", "move_pending = 1", B],
        ["a move set on a pending row", "moved_to_account_id = ?", A, B],
        ["a pending row made local", "domain = NULL", A],
      ];
      for (const [name, set, id, ...params] of refused) {
        expect(() => update(set, id, ...params), name).toThrow(REFUSED);
      }
      // A move and the bit written together, either way, pass.
      update("moved_to_account_id = ?, move_pending = 0", A, B);
      update("moved_to_account_id = NULL, move_pending = 1", A);
      const insert = (pending: SqlStorageValue, domain: string | null, moved: string | null = null) =>
        sql.exec(
          `INSERT INTO accounts (id, uri, username, domain, moved_to_account_id, move_pending)
					VALUES ('100000000000000004', 'https://remote.test/users/d', 'd', ?, ?, ?)`,
          domain,
          moved,
          pending,
        );
      expect(() => insert(2, "remote.test")).toThrow(REFUSED);
      expect(() => insert(1, null)).toThrow(REFUSED);
      expect(() => insert(1, "remote.test", A)).toThrow(REFUSED);
      insert(1, "remote.test");
      expect(sql.exec("SELECT id FROM accounts WHERE move_pending = 1 ORDER BY id").toArray()).toEqual([
        { id: A },
        { id: "100000000000000004" },
      ]);
    });
  });
});

describe("0126_directory_unmoved", () => {
  const NAME = "0126_directory_unmoved";
  const at = NAMES.indexOf(NAME);
  const INDEXES = [
    "accounts_directory_active",
    "accounts_directory_local_active",
    "accounts_directory_new",
    "accounts_directory_local_new",
  ];

  it("recreates the directory's four indexes with 0021's columns over the accounts that have not moved", async () => {
    expect(MIGRATIONS[at]?.foreignKeys).toBeUndefined();
    const store = freshStore();
    await runInDurableObject(store, async (_instance, state) => {
      const sql = state.storage.sql;
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at)));
      // A local and a remote account, each discoverable; then one moved, one discoverable with no move, one not
      // discoverable; the remote one moved to the local one.
      sql.exec(
        `INSERT INTO accounts (id, uri, username, domain, discoverable) VALUES
					('100000000000000001', 'https://kopje.test/ap/users/a', 'a', NULL, 1),
					('100000000000000002', 'https://remote.test/users/b', 'b', 'remote.test', 1),
					('100000000000000003', 'https://remote.test/users/c', 'c', 'remote.test', 1),
					('100000000000000004', 'https://remote.test/users/d', 'd', 'remote.test', 0)`,
      );
      sql.exec("UPDATE accounts SET moved_to_account_id = '100000000000000001' WHERE id = '100000000000000002'");
      // The rows an index holds, read through it with its own WHERE (INDEXED BY refuses a read the index cannot serve):
      // `unmovedOnly` after the upgrade, whose indexes name moved_to_account_id IS NULL.
      const held = (index: string, unmovedOnly: boolean) =>
        sql
          .exec<{ id: string }>(
            `SELECT id FROM accounts INDEXED BY ${index} WHERE discoverable = 1
						${index.startsWith("accounts_directory_local") ? "AND domain IS NULL" : ""}
						${index.endsWith("_new") ? "AND id > ''" : "AND (last_status_id IS NULL OR last_status_id IS NOT NULL)"}
						${unmovedOnly ? "AND moved_to_account_id IS NULL" : ""}
						ORDER BY id`,
          )
          .toArray()
          .map((row) => row.id);
      // Before: 0021's indexes, the moved account among the remote ones.
      expect(INDEXES.map((index) => [index, held(index, false)])).toEqual([
        ["accounts_directory_active", ["100000000000000001", "100000000000000002", "100000000000000003"]],
        ["accounts_directory_local_active", ["100000000000000001"]],
        ["accounts_directory_new", ["100000000000000001", "100000000000000002", "100000000000000003"]],
        ["accounts_directory_local_new", ["100000000000000001"]],
      ]);
      await upgradeAll(kernel(state, MIGRATIONS.slice(0, at + 1)));
      expect(INDEXES.map((index) => [index, sqlOf(sql, index)])).toEqual([
        [
          "accounts_directory_active",
          "CREATE INDEX accounts_directory_active ON accounts (last_status_id, id)\n  WHERE discoverable = 1 AND moved_to_account_id IS NULL",
        ],
        [
          "accounts_directory_local_active",
          "CREATE INDEX accounts_directory_local_active ON accounts (last_status_id, id)\n  WHERE discoverable = 1 AND moved_to_account_id IS NULL AND domain IS NULL",
        ],
        [
          "accounts_directory_new",
          "CREATE INDEX accounts_directory_new ON accounts (id) WHERE discoverable = 1 AND moved_to_account_id IS NULL",
        ],
        [
          "accounts_directory_local_new",
          "CREATE INDEX accounts_directory_local_new ON accounts (id)\n  WHERE discoverable = 1 AND moved_to_account_id IS NULL AND domain IS NULL",
        ],
      ]);
      // After: the moved account in none; the others as before.
      expect(INDEXES.map((index) => [index, held(index, true)])).toEqual([
        ["accounts_directory_active", ["100000000000000001", "100000000000000003"]],
        ["accounts_directory_local_active", ["100000000000000001"]],
        ["accounts_directory_new", ["100000000000000001", "100000000000000003"]],
        ["accounts_directory_local_new", ["100000000000000001"]],
      ]);
      // The index follows a move set or cleared after the upgrade.
      sql.exec("UPDATE accounts SET moved_to_account_id = NULL WHERE id = '100000000000000002'");
      sql.exec("UPDATE accounts SET moved_to_account_id = '100000000000000001' WHERE id = '100000000000000003'");
      expect(held("accounts_directory_new", true)).toEqual(["100000000000000001", "100000000000000002"]);
    });
  });
});

function sqlOf(sql: SqlStorage, index: string): string {
  return sql.exec<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?", index).one().sql;
}

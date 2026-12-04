import { runInDurableObject } from "cloudflare:test";
import { expect, inject, it } from "vitest";

import { syntheticCatalog } from "../../bench/migration-cpu/synthetic";
import { MIGRATIONS as SHIPPED } from "../../src/db/migrations";
import { MAX_REMOTE_PINS } from "../../src/domain/remote-collections";
import { MAX_RUNNING_REFRESHES } from "../../src/domain/reply-walk-reads";
import { WALK_STATUSES } from "../../src/domain/reply-walks";
import { REFERENCING_TABLES_SQL } from "../../src/platform/store-kernel";
import { BUILD, freshStore, testKernel, upgradeAll } from "../helpers";
import { alarmRecorder } from "../upgrade-observe";
import {
  excessPinsCount,
  heldPastCount,
  jamoKeysCount,
  MALFORMED_RUN,
  pastDescriptionsCount,
  planSeed,
  runSeedPlan,
  schemaProbe,
  SHAPE,
  summarizeSeed,
  WITHDRAWN_QUOTES,
} from "./seed";
import { checkRecorder, timed, upgradeSteps } from "./steps";

// The migration cost benchmark (RELEASING.md): pending migration files applied to a
// large, representative Store in workerd's local Durable Object SQLite, as an upgrade applies them, timed. The upgrade
// runs in steps, each an alarm invocation of its own in production (StoreKernel.upgrade): the bookmark, each file, and
// each referencing table's foreign-key check. Here the steps of the range run back to back in one test process, with
// no alarm latency. Wall time is advisory, and nothing here is judged by time: the Migration bench workflow
// (scripts/kopje-bench-range.sh) warns when the median of its runs at scale 1 is past UPGRADE_BUDGET_MS (two thirds of
// the 60 seconds of CPU a Store invocation may use under the shipped wrangler.jsonc's limits.cpu_ms) or a step's median
// is above half of that limit, and prints the per-step times, each step's growth from scale 0.1 to 1 and the head/base
// ratio. Those figures, with the range's shape and changes since the last screen, decide whether a release runs the
// release screen, which runs each step on Cloudflare and judges its CPU time (bench/migration-cpu, RELEASING.md). Local
// elapsed time stands in for CPU time. The checks run unless each file is declared foreignKeys: 'unchanged'
// (src/db/migrations.ts); the output's foreignKeyCheck says which ('store' or 'skipped'). A run under a marker without
// a plan (as a retry that cleared a hold leaves it) checks every table from the first; a valid plan keeps the checks
// done. retryEstimateMs estimates it: for a skipped check, the upgrade plus a timed run under such a marker after it
// (which checks only, the files being applied);
// otherwise the upgrade itself. It is reported, not judged: a real retry applies only the files left, so the estimate
// overstates it. An estimate past the budget is not fixed by dropping a declaration, which adds the same checks to the
// upgrade. That run must check each table REFERENCING_TABLES_SQL lists, in its order, and nothing else, the last
// check finishing the upgrade. The output's ms is the whole upgrade, its steps time each step on its own ({path,
// phase, name, ms}, test/bench/steps.ts; path 'normal' for the upgrade, 'marker' for that run, also printed as a
// table), and its seed gives the rows the seed's statements wrote (their rowsWritten, summed) and the database's size
// after them.
// Measure each file before its PR merges and the complete pending range before the release branch
// merges (RELEASING.md). Record file measurements in migration headers and PR descriptions.
// Upgrade overhead grows with the representative Store and varies with competing machine load;
// the owner's instance is not representative.
//
//   pnpm --filter kopje bench:migration                            the newest migration
//   KOPJE_BENCH_MIGRATION=0029_admin_reports pnpm --filter kopje bench:migration
//   KOPJE_BENCH_SCALE=0.01 pnpm --filter kopje bench:migration     a quick check of the script itself (not a measure)
//   KOPJE_BENCH_SHARED_HANDLES=0.1 pnpm --filter kopje bench:migration
//                                                                  one remote account in ten sharing an address (the
//                                                                  rows 0096_remote_handles rewrites)
//   KOPJE_BENCH_SYNTHETIC=q8 pnpm --filter kopje bench:migration   Q8 of #1761: the shipped catalog and its
//                                                                  qualification-only workload after it, the newest
//                                                                  (bench/migration-cpu/synthetic.ts)
//   KOPJE_BENCH_FROM=0040_report_notifications pnpm --filter kopje bench:migration
//                                                                  a release: every file from 0040 to the newest (or
//                                                                  to KOPJE_BENCH_MIGRATION) in one upgrade. Run it
//                                                                  before tagging, from the first file the previous
//                                                                  release did not carry.
//
// The Store is migrated up to the file before the one measured, then seeded (test/bench/seed.ts, scaled by
// KOPJE_BENCH_SCALE). The measured time is the whole upgrade, from before the bookmark to after the last step:
// Date.now() in workerd moves only between I/O events, so the clock is read across an await on each side.

export const UPGRADE_BUDGET_MS = 40_000;

// The directory indexes 0126_directory_unmoved rebuilds, each with the WHERE that reads every row it holds.
const DIRECTORY_ALL = "discoverable = 1 AND moved_to_account_id IS NULL";
const DIRECTORY_LOCAL = `${DIRECTORY_ALL} AND domain IS NULL`;
const DIRECTORY_INDEXES = [
  { name: "accounts_directory_active", where: DIRECTORY_ALL },
  { name: "accounts_directory_local_active", where: DIRECTORY_LOCAL },
  { name: "accounts_directory_new", where: DIRECTORY_ALL },
  { name: "accounts_directory_local_new", where: DIRECTORY_LOCAL },
];

declare module "vitest" {
  interface ProvidedContext {
    benchMigration: string;
    benchFrom: string;
    benchScale: string;
    benchWithdrawnQuotes: string;
    benchSharedHandles: string;
    benchSynthetic: string;
  }
}

it("applies the migration to the benchmark store and times each step", async () => {
  // The shipped catalog, or it and a qualification-only workload after it (bench/migration-cpu/synthetic.ts, Q8).
  const MIGRATIONS = syntheticCatalog(SHIPPED, inject("benchSynthetic"));
  const name = inject("benchMigration") || MIGRATIONS.at(-1)!.name;
  const scale = Number(inject("benchScale") || "1");
  const last = MIGRATIONS.findIndex((migration) => migration.name === name);
  expect(last, `no migration named ${name}`).toBeGreaterThan(0);
  const from = inject("benchFrom") || name;
  // The first file measured: the Store is migrated to the one before it, then seeded.
  const at = MIGRATIONS.findIndex((migration) => migration.name === from);
  expect(at, `no migration named ${from}`).toBeGreaterThan(0);
  expect(at, `${from} comes after ${name}`).toBeLessThanOrEqual(last);
  const applied = MIGRATIONS.slice(at, last + 1).map((migration) => migration.name);
  const budgetMs = UPGRADE_BUDGET_MS;
  const withdrawnQuotes = Number(inject("benchWithdrawnQuotes") || WITHDRAWN_QUOTES);
  expect([0, 0.5, 1], "KOPJE_BENCH_WITHDRAWN_QUOTES is 0, 0.5 or 1").toContain(withdrawnQuotes);
  const sharedHandles = Number(inject("benchSharedHandles") || "0");
  expect([0, 0.1], "KOPJE_BENCH_SHARED_HANDLES is 0 or 0.1").toContain(sharedHandles);

  const store = freshStore();
  // One call: between calls, the Store's own alarm would apply every migration.
  const { plan, seeded, measured } = await runInDurableObject(store, async (_instance, state) => {
    await state.storage.deleteAlarm();
    // Every kernel here sets the alarm an hour later than it asks (alarmRecorder). A step's successor is due a
    // millisecond after the clock, and the Store's own alarm would then run in any timer await of this call: it would
    // apply the files, or check the retry's tables, untimed beside the measured steps.
    const shifted = alarmRecorder(state).state;
    expect(await upgradeAll(testKernel(shifted, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
    const sql = state.storage.sql;
    // The upgrade marker: none once an upgrade has finished, so the measured one starts from the bookmark.
    const marker = () => sql.exec("SELECT value FROM kopje_state WHERE name = 'upgrade'").toArray();
    expect(marker()).toEqual([]);
    const has = schemaProbe(sql);
    const plan = planSeed({ at, last, scale, withdrawnQuotes, sharedHandles, has });
    const seed = { rowsWritten: runSeedPlan(state.storage, plan), databaseSize: sql.databaseSize };
    const { pinsPending, descriptionsPending, capPending } = plan;
    const count = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
    const heldPast = () => heldPastCount(sql);
    const excessPins = () => (pinsPending ? excessPinsCount(sql) : 0);
    const pastDescriptions = () => pastDescriptionsCount(sql);
    const jamoKeys = () => jamoKeysCount(sql);
    const seeded = summarizeSeed(sql, plan);
    expect(sql.exec("SELECT count(*) AS n FROM kopje_migrations").one().n).toBe(at);

    // The files, through the kernel, as an upgrade applies them: its steps, run back to back, each timed (header).
    const migrations = MIGRATIONS.slice(0, last + 1);
    const logs: Record<string, unknown>[] = [];
    const {
      value: { result, steps },
      ms,
    } = await timed(() =>
      upgradeSteps(testKernel(shifted, migrations, { log: (entry) => logs.push(entry) }), logs, "normal"),
    );
    const foreignKeyCheck = logs.find((entry) => entry.event === "kopje.store.upgrade.start")?.foreignKeyCheck;
    // A failed step keeps its marker by design: its cause is reported first.
    if (!result.ok) {
      throw new Error(`the upgrade failed: ${result.reason}: ${result.detail}`);
    }
    expect([steps[0]?.phase, marker()]).toEqual(["bookmark", []]);
    const jamoLeft = jamoKeys();
    const pinsLeft = pinsPending ? [count("status_pins"), excessPins()] : [0, 0];
    // 0105_media_description_bytes: the descriptions left past its bound, and the malformed runs it cut to it.
    const descriptions = descriptionsPending
      ? {
          past: pastDescriptions(),
          cut: count(`media_attachments WHERE ${MALFORMED_RUN} AND length(CAST(description AS BLOB)) = 40000`),
        }
      : undefined;
    // 0109_scheduled_media_cap: the uploads still held, those past four, and those it detached (held by none, with a
    // grace, at position 0, of the seeded ids).
    const heldLeft = capPending
      ? [
          count("media_attachments WHERE scheduled_status_id IS NOT NULL"),
          heldPast(),
          count(
            `media_attachments WHERE scheduled_status_id IS NULL AND gc_at IS NOT NULL AND position = 0
							AND id >= '750000000000000000' AND id < '770000000000000000'`,
          ),
        ]
      : [0, 0, 0];
    // 0091_live_local_quotes: the backfilled copies, the rows of its index, and the plan of its backfill.
    const liveQuotes = has("quotes", "withdrawn")
      ? {
          withdrawn: count("quotes WHERE local = 1 AND withdrawn = 1"),
          live: count("quotes INDEXED BY quotes_local_live WHERE local = 1 AND withdrawn = 0"),
          backfillPlan: sql
            .exec<{ detail: string }>(
              `EXPLAIN QUERY PLAN UPDATE quotes SET withdrawn = 1
								WHERE local = 1 AND (SELECT s.withdrawn FROM statuses s WHERE s.id = quotes.status_id) = 1`,
            )
            .toArray()
            .map((row) => row.detail),
        }
      : undefined;
    // 0094_quote_author_fetches: the column, and the quotes holding its default.
    const authorFetches = has("quotes", "author_fetches")
      ? { quotes: count("quotes"), zero: count("quotes WHERE author_fetches = 0") }
      : undefined;
    // 0104_quote_broadcast: the column, and the quotes holding its default.
    const quoteBroadcast = has("quotes", "broadcast")
      ? { quotes: count("quotes"), zero: count("quotes WHERE broadcast = 0") }
      : undefined;
    // 0098_card_attribution: the column, and the cards holding NULL.
    const cardAuthors = has("status_cards", "unverified_author_account_id")
      ? { cards: count("status_cards"), none: count("status_cards WHERE unverified_author_account_id IS NULL") }
      : undefined;
    // 0101_pin_refresh: the pending pins, and those holding the new column's default.
    const pinRefresh = has("collection_pins_pending", "refresh")
      ? { rows: count("collection_pins_pending"), pending: count("collection_pins_pending WHERE refresh = 0") }
      : undefined;
    // 0106_reply_walk_debts: the walks and nodes holding the new columns' defaults, and its partial indexes and new
    // tables, empty.
    const walkDebts = has("reply_walks", "debts_seen")
      ? {
          walks: count("reply_walks WHERE debt_walk IS NULL AND debt_after_walk IS NULL AND debts_seen = 0"),
          nodes: count("reply_walk_nodes WHERE lane = 0 AND scan_due = 0 AND depth = 0 AND resume_page IS NULL"),
          indexed: [
            count("reply_walk_nodes INDEXED BY reply_walk_nodes_owed WHERE lane <> 0"),
            count("reply_walk_nodes INDEXED BY reply_walk_nodes_scan WHERE scan_due = 1"),
          ],
          tables: [count("reply_walk_debts"), count("reply_walk_cursors")],
        }
      : undefined;
    // 0126_directory_unmoved: each directory index's rows, read through it with its own WHERE.
    const directoryIndexes = (
      sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'accounts_directory_new'")
        .toArray()[0]?.sql ?? ""
    ).includes("moved_to_account_id")
      ? DIRECTORY_INDEXES.map(({ name, where }) => count(`accounts INDEXED BY ${name} WHERE ${where}`))
      : undefined;
    // 0117_retraction_counts: its index's definition, and the retractions it holds.
    const retractionIndex = sql
      .exec<{ sql: string }>(
        "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'inbound_retractions_actor_expires'",
      )
      .toArray()
      .map((row) => ({
        sql: row.sql,
        rows: count("inbound_retractions INDEXED BY inbound_retractions_actor_expires"),
      }))[0];
    // 0120_tagged_collections: collections_url's definition and the collections it holds, and the new table, empty.
    const taggedCollections = has("status_collections")
      ? {
          sql: sql
            .exec<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'collections_url'")
            .one().sql,
          rows: count("collections INDEXED BY collections_url WHERE local = 0 AND url IS NOT NULL"),
          references: count("status_collections"),
        }
      : undefined;
    // 0092_reject_replays: its table, indexes (the unique key's included) and triggers, made and empty.
    const rejectReplays = has("reject_replays")
      ? {
          rows: count("reject_replays"),
          objects: sql
            .exec<{ type: string; name: string }>(
              "SELECT type, name FROM sqlite_schema WHERE tbl_name = 'reject_replays' OR name = 'reject_replays_follow_stored' ORDER BY type, name",
            )
            .toArray()
            .map((row) => `${row.type} ${row.name}`),
        }
      : undefined;
    // 0095_notification_policy_bots: the policies holding the new column's default.
    const botPolicies = has("notification_policies", "for_bots")
      ? count("notification_policies WHERE for_bots = 'accept'")
      : undefined;
    // 0096_remote_handles: the remote rows invalidated (each naming its own id), the refresh requests, and whether
    // accounts_domain_username is UNIQUE.
    const remoteHandles = has("accounts", "handle_refreshed_at")
      ? {
          invalidated: count("accounts WHERE domain IS NOT NULL AND username = '! ' || id"),
          refresh: count("collection_syncs WHERE refresh = 1"),
          unique: sql
            .exec<{ unique: number }>(
              "SELECT \"unique\" FROM pragma_index_list('accounts') WHERE name = 'accounts_domain_username'",
            )
            .one().unique,
        }
      : undefined;
    // 0097_profile_descriptions: its columns and triggers, and the accounts holding the columns' defaults.
    const profileSettings = has("accounts", "show_media_replies")
      ? {
          accounts: count(
            `accounts WHERE avatar_description = '' AND header_description = '' AND show_featured = 1 AND show_media = 1
							AND show_media_replies = 1`,
          ),
          columns: sql
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info('accounts') WHERE name LIKE '%description' OR name LIKE 'show_%' ORDER BY cid",
            )
            .toArray()
            .map((row) => row.name),
          triggers: sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'accounts_profile_settings_%' ORDER BY name",
            )
            .toArray()
            .map((row) => row.name),
        }
      : undefined;
    const measured = {
      result,
      ms,
      foreignKeyCheck,
      retryEstimateMs: ms,
      steps,
      seed,
      jamoLeft,
      pinsLeft,
      descriptions,
      heldLeft,
      liveQuotes,
      rejectReplays,
      authorFetches,
      botPolicies,
      remoteHandles,
      profileSettings,
      cardAuthors,
      pinRefresh,
      quoteBroadcast,
      walkDebts,
      retractionIndex,
      taggedCollections,
      directoryIndexes,
    };
    if (foreignKeyCheck !== "skipped") {
      return { plan, seeded, measured };
    }
    // A marker-bearing upgrade after the files: a marker without a plan, as a retry leaves it, then the steps on a fresh
    // kernel, which find nothing pending and check every table.
    sql.exec(
      "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
      JSON.stringify({ build: BUILD, bookmark: result.bookmark, at: 0, plan: null, step: null }),
    );
    const retryLogs: Record<string, unknown>[] = [];
    const recorded = checkRecorder(shifted);
    const {
      value: { result: resumed, steps: retrySteps, doneLogged },
      ms: resumedMs,
    } = await timed(() =>
      upgradeSteps(
        testKernel(recorded.state, migrations, { log: (entry) => retryLogs.push(entry) }),
        retryLogs,
        "marker",
      ),
    );
    // It took the marker's path, with the bookmark the marker kept: a check of each table the upgrade checks, in its
    // order (REFERENCING_TABLES_SQL), each run (its PRAGMA seen) and nothing else, the last one finishing the upgrade
    // and clearing the marker.
    expect(resumed).toEqual({ ok: true, done: true, bookmark: result.bookmark, applied: [] });
    const referencing = sql
      .exec<{ name: string }>(REFERENCING_TABLES_SQL)
      .toArray()
      .map((row) => row.name);
    expect(referencing.length).toBeGreaterThan(1);
    expect(retrySteps.map((step) => [step.phase, step.name])).toEqual(referencing.map((name) => ["verify", name]));
    expect(recorded.checked).toEqual(referencing);
    expect(doneLogged).toBe(true);
    expect(marker()).toEqual([]);
    await state.storage.deleteAlarm();
    return {
      plan,
      seeded,
      measured: { ...measured, retryEstimateMs: ms + resumedMs, steps: [...steps, ...retrySteps] },
    };
  });
  const {
    accounts,
    statuses,
    notifications,
    reports,
    inboundJobs,
    retractions,
    cards,
    pendingCards,
    featuredTags,
    hasTagKeys,
    skewedFeatures,
    skewedRows,
    revocations,
    familyJobs,
    localQuotes,
    remoteCollections,
  } = plan;
  expect(seeded).toMatchObject({
    accounts,
    local: SHAPE.local,
    statuses,
    notifications,
    reports,
    inboundJobs,
    retractions,
  });
  if (at > MIGRATIONS.findIndex((migration) => migration.name === "0067_status_cards")) {
    expect(seeded).toMatchObject({ cards, pendingCards });
  }
  if (at > MIGRATIONS.findIndex((migration) => migration.name === "0025_remote_collections")) {
    expect(seeded).toMatchObject({
      featuredTags: featuredTags + (hasTagKeys ? 2 * SHAPE.local + skewedFeatures : 0),
    });
  }
  if (at > MIGRATIONS.findIndex((migration) => migration.name === "0033_quotes")) {
    expect(seeded).toMatchObject({ revocations });
  }
  if (at > MIGRATIONS.findIndex((migration) => migration.name === "0023_notification_clears")) {
    expect(seeded).toMatchObject({ familyJobs: [familyJobs, familyJobs, SHAPE.local, familyJobs] });
  }
  expect(measured.result).toMatchObject({ ok: true, applied });
  // The hashtag keys were there to repair, and the repair ran.
  if (hasTagKeys && applied.includes("0087_tag_key_fixed_points") && skewedRows > 0) {
    expect([seeded.jamoKeys > 0, measured.jamoLeft]).toEqual([true, 0]);
  }
  // The excess pins were there to trim, and the trim kept each account's limit.
  if (seeded.pins > 0) {
    const pinningRemotes = Math.min(SHAPE.pinningRemotes, accounts - SHAPE.local);
    expect([seeded.excessPins, measured.pinsLeft]).toEqual([
      SHAPE.local + pinningRemotes,
      [SHAPE.local * 5 + pinningRemotes * 20, 0],
    ]);
  }
  // The directory seed as specified, from the starting schema the Store reports (not the guards that seed it): with
  // 0021's indexes, every local account and three in four remote ones discoverable; with 0060's column, one in 100
  // remote ones moved to the next account. The seeded rows are those, before anything is measured.
  let discoverable = 0;
  let moved = 0;
  let listed = 0;
  for (let i = 0; i < accounts; i++) {
    const local = i < SHAPE.local;
    const isDiscoverable = seeded.directorySchema && (local || i % 4 !== 0);
    const isMoved = seeded.movesSchema && !local && i % 100 === 1 && i + 1 < accounts;
    discoverable += isDiscoverable ? 1 : 0;
    moved += isMoved ? 1 : 0;
    listed += isDiscoverable && !isMoved ? 1 : 0;
  }
  expect([seeded.directorySchema, seeded.movesSchema]).toEqual([
    at > MIGRATIONS.findIndex((migration) => migration.name === "0021_directory"),
    at > MIGRATIONS.findIndex((migration) => migration.name === "0060_account_moves"),
  ]);
  expect({ discoverable: seeded.discoverable, moved: seeded.moved }).toEqual({ discoverable, moved });
  // The directory's accounts were there to reindex, and each rebuilt index holds the discoverable accounts that have not
  // moved (the local ones for the two local indexes). A range from before 0021 or 0060 seeds none or no move.
  if (applied.includes("0126_directory_unmoved")) {
    const local = seeded.directorySchema ? SHAPE.local : 0;
    if (seeded.directorySchema) {
      expect(local).toBeGreaterThan(0);
      expect(listed).toBeGreaterThan(local);
    }
    expect(measured.directoryIndexes).toEqual([listed, local, listed, local]);
  }
  // The retractions were there to index, and the index holds every one.
  if (applied.includes("0117_retraction_counts")) {
    expect(measured.retractionIndex).toEqual({
      sql: "CREATE INDEX inbound_retractions_actor_expires ON inbound_retractions (actor_uri, expires_at)",
      rows: retractions,
    });
  }
  // The remote collections were there to index, the index holds every one, the new table is empty, and the upgrade
  // checked every reference. A range from before 0103 seeds no collection.
  if (applied.includes("0120_tagged_collections")) {
    const collections =
      at > MIGRATIONS.findIndex((migration) => migration.name === "0103_collections") ? remoteCollections : 0;
    expect([seeded.collections, measured.taggedCollections]).toEqual([
      [collections, collections],
      {
        sql: "CREATE INDEX collections_url ON collections (url, uri) WHERE local = 0 AND url IS NOT NULL",
        rows: collections,
        references: 0,
      },
    ]);
    expect(measured.foreignKeyCheck).toBe("store");
  }
  // The held uploads past four were there to detach, and the upgrade kept four of each scheduled status.
  if (seeded.scheduled > 0) {
    const past = Math.min(SHAPE.heldPastStatuses, seeded.scheduled) * SHAPE.heldPast;
    expect([seeded.held, seeded.heldPast]).toEqual([seeded.scheduled * 4 + past, past]);
    expect(measured.heldLeft).toEqual([seeded.scheduled * 4, 0, past]);
  }
  // The local quotes were there to copy and index, and the backfill read each once, its status by primary key.
  if (applied.includes("0091_live_local_quotes")) {
    expect(seeded.localQuotes).toBe(localQuotes);
    expect(seeded.withdrawnQuotes).toBe(
      Array.from({ length: localQuotes }, (_, i) => Math.floor(i / 20) % 2 < withdrawnQuotes * 2).filter(Boolean)
        .length,
    );
    expect(measured.liveQuotes).toMatchObject({
      withdrawn: seeded.withdrawnQuotes,
      live: localQuotes - seeded.withdrawnQuotes,
    });
    expect(measured.liveQuotes?.backfillPlan).toEqual([
      "SCAN quotes",
      "CORRELATED SCALAR SUBQUERY 1",
      "SEARCH s USING INDEX sqlite_autoindex_statuses_1 (id=?)",
    ]);
  }
  // 0092 made its table empty, with its four indexes and three triggers, and its upgrade checked every reference.
  if (applied.includes("0092_reject_replays")) {
    expect(measured.rejectReplays).toEqual({
      rows: 0,
      objects: [
        "index reject_replays_failing",
        "index reject_replays_follower",
        "index reject_replays_fresh",
        "index sqlite_autoindex_reject_replays_1",
        "table reject_replays",
        "trigger reject_replays_follow_stored",
        "trigger reject_replays_guard_insert",
        "trigger reject_replays_guard_update",
      ],
    });
    expect(measured.foreignKeyCheck).toBe("store");
  }
  // 0094 tested its CHECK against every seeded quote, received and local, each taking the default.
  if (applied.includes("0094_quote_author_fetches")) {
    expect(seeded.quotes).toBeGreaterThan(0);
    expect(measured.authorFetches).toEqual({ quotes: seeded.quotes, zero: seeded.quotes });
  }
  // 0095 tested its CHECK on a policy of each local account, which kept the default.
  if (applied.includes("0095_notification_policy_bots")) {
    expect([seeded.policies, measured.botPolicies]).toEqual([SHAPE.local, SHAPE.local]);
  }
  // 0096 rewrote every seeded shared or reserved-form remote row to its own id, asked for each one's refresh, made
  // the address index UNIQUE, and its upgrade checked every reference.
  if (applied.includes("0096_remote_handles")) {
    expect(seeded.collectionSyncs).toBe(Math.min(Math.round(SHAPE.collectionSyncs * scale), accounts - SHAPE.local));
    if (sharedHandles > 0) {
      expect([seeded.sharedHandles > 0, seeded.reservedHandles > 0]).toEqual([true, true]);
    }
    const rewritten = seeded.sharedHandles + seeded.reservedHandles;
    expect(measured.remoteHandles).toEqual({ invalidated: rewritten, refresh: rewritten, unique: 1 });
    expect(measured.foreignKeyCheck).toBe("store");
  }
  // 0097 added the five columns and two triggers, every account holding the defaults, and checked no reference.
  if (applied.includes("0097_profile_descriptions")) {
    expect(measured.profileSettings).toEqual({
      accounts,
      columns: ["avatar_description", "header_description", "show_featured", "show_media", "show_media_replies"],
      triggers: ["accounts_profile_settings_insert", "accounts_profile_settings_update"],
    });
  }
  // 0098 added the column to every seeded card, attached and pending, each holding NULL.
  if (applied.includes("0098_card_attribution")) {
    expect(seeded.cards).toBeGreaterThan(0);
    const cards = seeded.cards + seeded.pendingCards;
    expect(measured.cardAuthors).toEqual({ cards, none: cards });
  }
  // 0101 tested its CHECK on every seeded pending pin, each holding the default (a pending row).
  if (applied.includes("0101_pin_refresh")) {
    const rows = Math.min(Math.round(SHAPE.collectionSyncs * scale), accounts - SHAPE.local) * MAX_REMOTE_PINS;
    expect([seeded.pendingPins, measured.pinRefresh]).toEqual([rows, { rows, pending: rows }]);
  }
  // 0104 tested its CHECK against every seeded quote, received and local, each taking the default.
  if (applied.includes("0104_quote_broadcast")) {
    expect(seeded.quotes).toBeGreaterThan(0);
    expect(measured.quoteBroadcast).toEqual({ quotes: seeded.quotes, zero: seeded.quotes });
  }
  // 0105 found the seeded descriptions past its bound and rewrote each within it, the malformed runs to 40,000 bytes.
  if (applied.includes("0105_media_description_bytes")) {
    expect(seeded.malformedDescriptions).toBeGreaterThan(0);
    expect(seeded.pastDescriptions).toBeGreaterThan(seeded.malformedDescriptions);
    expect(measured.descriptions).toEqual({ past: 0, cut: seeded.malformedDescriptions });
  }
  // 0106 tested its CHECKs on every seeded walk and node, each holding the defaults, indexed the nodes (none in either
  // partial index), and its upgrade checked every reference. A range from 0099 on seeds no walk.
  if (applied.includes("0106_reply_walk_debts")) {
    const walks = applied.includes("0099_reply_walks") ? 0 : Math.min(Math.round(SHAPE.replyWalks * scale), statuses);
    const nodes = walks + Math.min(MAX_RUNNING_REFRESHES, walks) * (WALK_STATUSES - 1);
    expect([seeded.replyWalks, measured.walkDebts]).toEqual([
      [walks, nodes],
      { walks, nodes, indexed: [0, 0], tables: [0, 0] },
    ]);
    expect(measured.foreignKeyCheck).toBe("store");
  }
  const { ms, foreignKeyCheck, retryEstimateMs, steps, seed } = measured;
  // Each step's time, for a reader; nothing here is judged by time.
  const table = steps.map((step) => `${step.path}\t${step.phase}\t${step.ms}\t${step.name}`);
  console.log(["path\tphase\tms\tname", ...table].join("\n"));
  // scripts/kopje-bench-range.sh reads this line, its keys in this order.
  console.log(
    JSON.stringify({
      migrations: applied,
      scale,
      sharedHandles,
      seeded,
      ms,
      budgetMs,
      foreignKeyCheck,
      retryEstimateMs,
      steps,
      seed,
    }),
  );
}, 3_600_000);

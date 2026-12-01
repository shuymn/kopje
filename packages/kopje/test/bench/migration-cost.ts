import { runInDurableObject } from "cloudflare:test";
import { expect, inject, it } from "vitest";

import { MIGRATIONS } from "../../src/db/migrations";
import { MAX_FEATURED_TAGS } from "../../src/domain/featured-tags";
import { MAX_REMOTE_PINS } from "../../src/domain/remote-collections";
import { CREATE_WALK_WAITING } from "../../src/domain/reply-walk-create";
import { MAX_RUNNING_REFRESHES } from "../../src/domain/reply-walk-reads";
import { WALK_STATUSES } from "../../src/domain/reply-walks";
import { JOURNAL_SPAN } from "../../src/domain/stream-journal";
import snapshots from "../fixtures/bench-seed-snapshot.json";
import { BUILD, freshStore, testKernel, upgradeAll } from "../helpers";
import { alarmRecorder } from "../upgrade-observe";
import { seedDigest } from "./seed-digest";

// The migration cost benchmark (RELEASING.md): pending migration files applied to a
// large, representative Store in workerd's local Durable Object SQLite, as an upgrade applies them, timed. The upgrade
// runs in steps, each an alarm invocation of its own in production (StoreKernel.upgrade): the bookmark, each file, and
// each referencing table's foreign-key check. Here the steps of the range run back to back in one test process, with
// no alarm latency, and together must finish in at most UPGRADE_BUDGET_MS, two thirds of the 60 seconds of CPU a Store
// invocation may use under the shipped configs' limits.cpu_ms (wrangler.jsonc, test-node/wrangler-configs.test.ts).
// That bounds the upgrade's total work, which no longer has to fit one invocation, so it is stricter than needed; it
// does not measure the costliest step. Local elapsed time stands in for CPU time. The checks run unless each file is
// declared foreignKeys: 'unchanged' (src/db/migrations.ts); the output's foreignKeyCheck says which ('store' or
// 'skipped'). A run under a marker without a plan (as a retry that cleared a hold leaves it) checks every table from
// the first; a valid plan keeps the checks done. retryEstimateMs estimates it: for a skipped check, the upgrade plus a
// timed run under such a marker after it (which checks only, the files being applied);
// otherwise the upgrade itself. It is reported, not judged: a real retry applies only the files left, so the estimate
// overstates it. An estimate past the budget is not fixed by dropping a declaration, which adds the same checks to the
// upgrade.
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
//   KOPJE_BENCH_FROM=0040_report_notifications pnpm --filter kopje bench:migration
//                                                                  a release: every file from 0040 to the newest (or
//                                                                  to KOPJE_BENCH_MIGRATION) in one upgrade. Run it
//                                                                  before tagging, from the first file the previous
//                                                                  release did not carry.
//
// The Store is migrated up to the file before the one measured, then seeded with SQL of the current schema, in this
// file's shape (scaled by KOPJE_BENCH_SCALE):
//   - 1,000,000 accounts: 20 local accounts (with their local_accounts rows), the rest remote over 1,000 domains;
//   - 3,000,000 accepted follows, three per account, among all accounts;
//   - 2,000,000 statuses, two per remote account in turn, each with a mention of another account and a hashtag (one
//     of 1,000 names), every other one a reply to the one before it;
//   - 2,000,000 notifications of the local accounts in turn, a mention by each status's author;
//   - 10,000 reports by the local accounts of remote accounts, naming one status each, and (from migration
//     0040_report_notifications on) an admin.report of each to the first local account; 1,000 pushes (MAX_PUSH_BACKLOG)
//     of those notifications, to one subscription;
//   - 10,000 moderation log rows (MODERATION_LOG_KEEP), half of them naming reports (some above the newest report),
//     the rest accounts; and the moderation jobs that name a report bound: 180 local ones (the tokens, suspension and
//     reach jobs of each local account over three generations) and (from 0045_remote_suspension on) 1,000 remote
//     account jobs with a bound, and a domain job with its fan-out of 10,000 account jobs without one;
//   - 200,000 quotes (from migration 0033_quotes on), one by every tenth status, each of the status after it, in each
//     stored state in turn (a quarter accepted); and (from 0039_quotes_local on) 200,000 local quotes, each by a local
//     status of the local accounts in turn, public, unlisted, private and direct in turn, in each of the five states in
//     turn, its quoting status withdrawn for the share KOPJE_BENCH_WITHDRAWN_QUOTES gives (0, 0.5 or 1; by default 1,
//     the slowest measured for 0091_live_local_quotes, which copies and indexes them);
//   - 2,000,000 favourites, one of each status in a scattered order, by remote accounts in turn, each with its Like id;
//   - 200,000 boosts on top of the statuses, public and unlisted in turn, each of a different status by another
//     remote account;
//   - 500,000 outbound activities of the local accounts in turn, each about one status, one in ten superseded (what
//     waits for delivery, and what given-up rows keep for retries);
//   - 50,000 follow answers of the local accounts in turn (Accept and Reject alternately, as followAnswerActivity
//     builds them), each of a remote account's Follow;
//   - a delivery row of every outbound activity, the retained history: the first 10,000 (the backlog cap) active,
//     the rest given up;
//   - 500,000 media attachments, one of every fourth status, with a URL, a description and a meta of 75 bytes;
//   - 100,000 earlier versions (status_edits), one of every twentieth status;
//   - 100,000 instance domain blocks (from migration 0046_instance_domain_blocks on), one in ten a suspend;
//   - 200,000 attached status cards (from migration 0067_status_cards on), one of every tenth status, and 10,000
//     pending ones of the statuses after the first 10,000 of those;
//   - 100,000 featured hashtags (from migration 0025_remote_collections on), MAX_FEATURED_TAGS of each of the first
//     10,000 accounts;
//   - 10,000 inbound jobs, status deletions of the first statuses, every other one finished;
//   - 1,000,000 inbound retractions, one by each of as many remote actors, expiring over the next 30 days;
//   - 10,000 remote collections (while 0120_tagged_collections is pending, from 0103_collections on), 10 of each of
//     the first 1,000 remote accounts, in Mastodon's two route shapes on one host, a subdomain of the owner's padded so
//     that each url (/collections/:id) is 250 bytes and each uri (/ap/users/:account_id/collections/:id) 278;
//   - a notification policy of each local account (from migration 0020_notification_policies on), every condition at
//     its default;
//   - the other job families' rows: 10,000 stamp revocations (from 0033_quotes on), every other one done, by the
//     remote accounts in turn; 1,000 domain blocks of the local accounts in turn, each with its cleanup; 1,000
//     notification request jobs of the local accounts in turn, each from another remote account; a clear of each
//     local account's notifications; 1,000 dismissed groups of the local accounts in turn; and the values earlier builds
//     stored through JavaScript numbers (from 0084_family_job_attempts, which normalizes them): half the request jobs'
//     cursors a REAL, the local reach jobs at a numeric followers cursor, the suspension jobs' REAL bounds, and the
//     domain fan-out's account jobs severing from 'accepted N';
//   - values past their stored bounds, which are not scaled, each set only while the migration that bounds it is
// still to apply (its triggers refuse them after): for 0048_stored_bounds (RES-2) 100 statuses with 140,000 bytes of
// content, 10 of them with a content warning of 400,000 U+0001, 1,000 remote accounts with a display name of 3,000
// characters and a 2,210-byte profile URL, and 1,000 media rows with a 2,210-byte URL and a description of 12,000
// characters; for 0049_instance_bounds one row past its bound of each covered instance setting (a 2,000 code point
// title and description, a 300-byte contact address, 70,000 bytes of rules, three 60,000-byte documents, a malformed
// date, switch and two stamps); for 0089_pin_cap (from 0025_remote_collections on) each local account pinning 120,000
// statuses, all but five past PIN_LIMIT, so its trim sorts 2,400,000 pins and deletes 2,399,900 (the slower of the two
// distributions of that total measured; the other, 100,000 remote accounts pinning 22 each, is pinningRemotes). It
// grows every table a phase A migration reads (accounts, follows, statuses with their
// mentions and tags, notifications, reports, quotes), what 0043_read_window_indexes indexes (favourites, boosts), what
// 0045_remote_suspension indexes (accounts, outbound activities), what 0048_stored_bounds rewrites (accounts, statuses,
// media attachments, earlier versions), what 0049_instance_bounds rewrites and indexes (instance settings, instance
// domain blocks), what 0051_follow_answer_pairs reads and rewrites (outbound activities, accounts, deliveries), what
// 0052_favourite_likes indexes (the favourites' Like ids), what 0053_custom_emoji_snapshots alters (accounts, statuses,
// earlier versions) and what 0054_remote_reports reads and rewrites (reports, their notifications and pushes, the
// moderation log and both job tables); 0055_local_custom_emojis reads no row (it adds an empty table);
// 0056_announcements copies the streaming journal, so from it on the journal is full: 4,097 rows, the largest span its
// triggers leave (JOURNAL_SPAN, domain/stream-journal.ts); 0057_trends reads no row (it adds five empty tables and two
// triggers); 0062_account_warnings and 0063_account_warning_notifications_key each index the notifications (the table
// 0062 adds is empty); 0067_status_cards and 0068_remote_field_verification read no row (each adds an empty table);
// 0069_card_embeds adds columns to status_cards and recreates its triggers (no row read, the rows seeded so that a
// rewrite would show) and adds an empty table; 0070_card_images does the same, its attached cards seeded with 0069's
// columns, and indexes status_cards' image link (card_images starts empty); 0071_link_trends adds columns to
// status_cards and recreates its triggers (no row read), indexes the public cards (status_cards) and the public boosts
// (statuses, its 200,000 boosts among them) and adds three empty tables; 0076_field_link_checks reads no row (it adds a
// column of local_accounts and two triggers); 0078_featured_tags_order indexes featured_tags; 0079_filter_text_units
// reads no row (a column of statuses and three triggers); 0080_inbound_job_attempts adds two checked columns to
// inbound_jobs and indexes it; 0082_public_replies indexes the statuses' public and unlisted replies (1,000,000 of
// them); 0083_kept_boosts reindexes the kept public and unlisted boosts (statuses, its 200,000 boosts among them);
// 0084_family_job_attempts adds the job attempts columns to the other job tables and indexes them; 0089_pin_cap sorts
// the pins of every account holding more than five and deletes the excess; 0093_annual_reports reads one
// instance_settings row by its key (it adds an empty table, its index and two triggers); 0094_quote_author_fetches
// adds a checked column to quotes, which SQLite tests against every quote; 0095_notification_policy_bots tests its
// column's CHECK on every notification_policies row; 0096_remote_handles reads every remote account twice (its
// reserved-form pass, and its shared-address pass with a seek of accounts_domain_username each), rebuilds that index
// UNIQUE and reads the pending collection syncs (10,000 seeded while it is pending; KOPJE_BENCH_SHARED_HANDLES=0.1 also
// seeds the shared addresses and reserved-form usernames it rewrites, 100,000 and 1,000 of the remote accounts);
// 0097_profile_descriptions reads no row (five columns of accounts with constant defaults and no CHECK, and two
// triggers); 0098_card_attribution adds a column to status_cards and recreates its triggers (no row read, the attached
// and pending cards seeded); 0101_pin_refresh tests its column's CHECK on every collection_pins_pending row
// (MAX_REMOTE_PINS of each of SHAPE.collectionSyncs remote accounts, seeded while it is pending);
// 0102_quote_state_stream reads no row (one trigger); 0104_quote_broadcast adds a checked column to quotes, which
// SQLite tests against each quote, as 0094 does; 0105_media_description_bytes reads every media attachment's
// description and rewrites the imported ones seeded while it is pending (1,000 malformed runs of 50,000 bytes and 1,000
// BLOBs of 10,000, after longMedia's rows); 0106_reply_walk_debts tests its columns' CHECKs on every reply_walks and
// reply_walk_nodes row and reads every node for its two partial indexes (SHAPE.replyWalks walks of the first statuses,
// seeded while it is pending: MAX_RUNNING_REFRESHES context walks running with WALK_STATUSES nodes each, the rest
// create walks waiting with their root node), and as it creates tables its upgrade checks every reference;
// 0109_scheduled_media_cap walks the held uploads (media_attachments_scheduled) and detaches those past each scheduled
// status's first four (while it is pending: 6,000 scheduled statuses, TOTAL_LIMIT of each local account, holding four
// uploads each, and the first 100 holding 1,000 more each, not scaled, so it detaches 100,000); 0117_retraction_counts
// indexes every inbound retraction; 0120_tagged_collections scans every collections row for collections_url, sorting
// the remote rows' (url, uri) keys (SHAPE.collections seeded while it is pending), and as it creates a table its
// upgrade checks every reference of the Store. A migration that reads another table must add it here before it is
// measured. The measured time is the whole upgrade, from before the bookmark to after the last step: Date.now() in
// workerd moves only between I/O events, so the clock is read across an await on each side.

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

// The share of the local quotes whose quoting status is withdrawn (SHAPE.localQuotes): the slowest of 0, 0.5 and 1
// measured for 0091_live_local_quotes.
const WITHDRAWN_QUOTES = 1;

declare module "vitest" {
  interface ProvidedContext {
    benchMigration: string;
    benchFrom: string;
    benchScale: string;
    benchReportOnly: boolean;
    benchWithdrawnQuotes: string;
    benchSharedHandles: string;
    benchSeedSnapshot: boolean;
  }
}

const SHAPE = {
  accounts: 1_000_000,
  local: 20,
  domains: 1_000,
  follows: 3,
  statuses: 2_000_000,
  notifications: 2_000_000,
  reports: 10_000,
  pushes: 1_000,
  moderationLog: 10_000,
  remoteJobs: 1_000,
  domainFanOut: 10_000,
  quotes: 200_000,
  localQuotes: 200_000,
  favourites: 2_000_000,
  boosts: 200_000,
  outbound: 500_000,
  followAnswers: 50_000,
  active: 10_000,
  media: 500_000,
  edits: 100_000,
  instanceBlocks: 100_000,
  cards: 200_000,
  pendingCards: 10_000,
  featuredTags: 100_000,
  tagNames: 20_000,
  tagRows: 200_000,
  skewedRows: 100_000,
  skewedFeatures: 100_000,
  inboundJobs: 10_000,
  retractions: 1_000_000,
  revocations: 10_000,
  familyJobs: 1_000,
  collectionSyncs: 10_000,
  // Remote collections while 0120_tagged_collections is pending, collectionsPerAccount of each of the first remote
  // accounts.
  collections: 10_000,
  collectionsPerAccount: 10,
  // Walks of replies while 0106_reply_walk_debts is pending, of the first statuses: MAX_RUNNING_REFRESHES context walks
  // running, the rest create walks waiting.
  replyWalks: 10_000,
  // Rows past their stored bounds (not scaled).
  longContent: 100,
  longSpoilers: 10,
  longAccounts: 1_000,
  longMedia: 1_000,
  // Imported descriptions 0105_media_description_bytes rewrites (not scaled): malformed runs past its byte bound, and
  // BLOBs at the largest 0048's triggers accept, in the media rows after longMedia's.
  malformedDescriptions: 1_000,
  blobDescriptions: 1_000,
  // Pins while 0089_pin_cap is pending (not scaled): of each local account, and of each of pinningRemotes remote
  // accounts (none: the measured worst case concentrates the pins in the local accounts).
  localPins: 120_000,
  pinningRemotes: 0,
  remotePins: 22,
  // Scheduled statuses while 0109_scheduled_media_cap is pending, each holding four uploads; and (not scaled) the
  // first heldPastStatuses holding heldPast more each.
  scheduled: 6_000,
  heldPastStatuses: 100,
  heldPast: 1_000,
};

it("applies the migration to the benchmark store within the budget", async () => {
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
  const accounts = Math.round(SHAPE.accounts * scale);
  const statuses = Math.round(SHAPE.statuses * scale);
  const notifications = Math.min(Math.round(SHAPE.notifications * scale), statuses);
  const reports = Math.round(SHAPE.reports * scale);
  const quotes = Math.min(Math.round(SHAPE.quotes * scale), Math.floor(statuses / 10));
  const localQuotes = Math.round(SHAPE.localQuotes * scale);
  const withdrawnQuotes = Number(inject("benchWithdrawnQuotes") || WITHDRAWN_QUOTES);
  expect([0, 0.5, 1], "KOPJE_BENCH_WITHDRAWN_QUOTES is 0, 0.5 or 1").toContain(withdrawnQuotes);
  const sharedHandles = Number(inject("benchSharedHandles") || "0");
  expect([0, 0.1], "KOPJE_BENCH_SHARED_HANDLES is 0 or 0.1").toContain(sharedHandles);
  const favourites = Math.min(Math.round(SHAPE.favourites * scale), statuses);
  const boosts = Math.min(Math.round(SHAPE.boosts * scale), Math.floor(statuses / 10));
  const outbound = Math.round(SHAPE.outbound * scale);
  const followAnswers = Math.round(SHAPE.followAnswers * scale);
  const media = Math.min(Math.round(SHAPE.media * scale), Math.floor(statuses / 4));
  const edits = Math.min(Math.round(SHAPE.edits * scale), Math.floor(statuses / 20));
  const instanceBlocks = Math.round(SHAPE.instanceBlocks * scale);
  const cards = Math.min(Math.round(SHAPE.cards * scale), Math.floor(statuses / 10));
  const pendingCards = Math.min(Math.round(SHAPE.pendingCards * scale), cards);
  const featuredTags = Math.min(Math.round(SHAPE.featuredTags * scale), accounts * MAX_FEATURED_TAGS);
  const inboundJobs = Math.min(Math.round(SHAPE.inboundJobs * scale), statuses);
  const retractions = Math.round(SHAPE.retractions * scale);
  const remoteCollections = Math.min(
    Math.round(SHAPE.collections * scale),
    (accounts - SHAPE.local) * SHAPE.collectionsPerAccount,
  );
  const revocations = Math.round(SHAPE.revocations * scale);
  const familyJobs = Math.min(Math.round(SHAPE.familyJobs * scale), accounts - SHAPE.local);
  const hasTagKeys = at > MIGRATIONS.findIndex((m) => m.name === "0057_trends");
  // Whether the starting schema has the directory (0021_directory) and moves (0060_account_moves) to seed.
  const seededDirectory = at > MIGRATIONS.findIndex((m) => m.name === "0021_directory");
  const seededMoves = at > MIGRATIONS.findIndex((m) => m.name === "0060_account_moves");
  const tagRows = Math.min(Math.round(SHAPE.tagRows * scale), statuses);
  const skewedRows = Math.min(Math.round(SHAPE.skewedRows * scale), Math.max(statuses - tagRows, 0));
  const skewedFeatures = Math.max(
    0,
    Math.min(Math.round(SHAPE.skewedFeatures * scale), 2 * (accounts - SHAPE.local - 20_000)),
  );

  const store = freshStore();
  // One call: between calls, the Store's own alarm would apply every migration.
  const { seeded, measured } = await runInDurableObject(store, async (_instance, state) => {
    await state.storage.deleteAlarm();
    // Every kernel here sets the alarm an hour later than it asks (alarmRecorder). A step's successor is due a
    // millisecond after the clock, and the Store's own alarm would then run in any timer await of this call: it would
    // apply the files, or check the retry's tables, untimed beside the measured steps.
    const shifted = alarmRecorder(state).state;
    expect(await upgradeAll(testKernel(shifted, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
    const sql = state.storage.sql;
    // Numbers are bound as REAL by workerd, which SQLite's % keeps REAL: every number is cast to an integer first.
    const run = (query: string, ...params: SqlStorageValue[]) =>
      state.storage.transactionSync(() =>
        sql
          .exec(
            query.replace(/\?(\d)/g, (_, n: string) =>
              typeof params[Number(n) - 1] === "number" ? `CAST(?${n} AS INTEGER)` : `?${n}`,
            ),
            ...params,
          )
          .toArray(),
      );
    const now = "2026-10-01T00:00:00.000Z";
    // Account i has the id 100000000000000000 + i; the first SHAPE.local are local.
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO accounts (id, uri, username, domain, display_name, inbox_url, shared_inbox_url, created_at)
			SELECT CAST(100000000000000000 + i AS TEXT),
				CASE WHEN i < ?2 THEN 'https://kopje.bench/ap/users/l' || i ELSE 'https://d' || (i % ?3) || '.bench/users/u' || i END,
				CASE WHEN i < ?2 THEN 'l' || i ELSE 'u' || i END,
				CASE WHEN i < ?2 THEN NULL ELSE 'd' || (i % ?3) || '.bench' END,
				'Account ' || i,
				CASE WHEN i < ?2 THEN NULL ELSE 'https://d' || (i % ?3) || '.bench/users/u' || i || '/inbox' END,
				CASE WHEN i < ?2 THEN NULL ELSE 'https://d' || (i % ?3) || '.bench/inbox' END,
				?4
			FROM n`,
      accounts,
      SHAPE.local,
      SHAPE.domains,
      now,
    );
    run(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey)
			SELECT id, username || '@kopje.bench', X'00', X'00', 'k' FROM accounts WHERE domain IS NULL`,
    );
    // The profile directory's accounts, which 0126_directory_unmoved reindexes: every local account and three in four
    // remote ones discoverable, and one in 100 remote ones moved to the next account.
    if (seededDirectory) {
      run(
        `UPDATE accounts SET discoverable = 1
				WHERE domain IS NULL OR (CAST(id AS INTEGER) - 100000000000000000) % 4 <> 0`,
      );
    }
    if (seededMoves) {
      run(
        `UPDATE accounts SET moved_to_account_id = CAST(CAST(id AS INTEGER) + 1 AS TEXT)
				WHERE domain IS NOT NULL AND (CAST(id AS INTEGER) - 100000000000000000) % 100 = 1
					AND CAST(id AS INTEGER) - 100000000000000000 + 1 < ?1`,
        accounts,
      );
    }
    // Follows: account i follows i + 1, i + 2 and i + 3 (mod the accounts), each pair once.
    for (let k = 1; k <= SHAPE.follows; k++) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO follows (account_id, target_account_id, state, created_at)
				SELECT CAST(100000000000000000 + i AS TEXT), CAST(100000000000000000 + (i + ?2) % ?1 AS TEXT), 'accepted', ?3
				FROM n`,
        accounts,
        k,
        now,
      );
    }
    // Statuses of the remote accounts in turn, in batches (each a transaction), with a mention and a hashtag.
    const remote = accounts - SHAPE.local;
    const batch = 250_000;
    for (let start = 0; start < statuses; start += batch) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, created_at, in_reply_to_uri,
					in_reply_to_id)
				SELECT CAST(500000000000000000 + i AS TEXT), 'https://bench.example/s/' || i,
					CAST(100000000000000000 + ?3 + i % ?4 AS TEXT), 'public', '<p>status ' || i || '</p>', ?5, ?5,
					CASE WHEN i % 2 = 1 THEN 'https://bench.example/s/' || (i - 1) END,
					CASE WHEN i % 2 = 1 THEN CAST(500000000000000000 + i - 1 AS TEXT) END
				FROM n`,
        start,
        Math.min(start + batch, statuses),
        SHAPE.local,
        remote,
        now,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id)
				SELECT CAST(500000000000000000 + i AS TEXT), CAST(100000000000000000 + (?3 + i % ?4 + 1) % ?5 AS TEXT), 0, 0,
					CAST(100000000000000000 + ?3 + i % ?4 AS TEXT)
				FROM n`,
        start,
        Math.min(start + batch, statuses),
        SHAPE.local,
        remote,
        accounts,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO status_tags (status_id, name, public)
				SELECT CAST(500000000000000000 + i AS TEXT), 'tag' || (i % 1000), 1 FROM n`,
        start,
        Math.min(start + batch, statuses),
      );
    }
    // Notifications: status i mentions local account i % SHAPE.local, by its author, in batches.
    for (let start = 0; start < notifications; start += batch) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO notifications (account_id, type, from_account_id, status_id, created_at)
				SELECT CAST(100000000000000000 + i % ?3 AS TEXT), 'mention', CAST(100000000000000000 + ?3 + i % ?4 AS TEXT),
					CAST(500000000000000000 + i AS TEXT), ?5
				FROM n`,
        start,
        Math.min(start + batch, notifications),
        SHAPE.local,
        remote,
        now,
      );
    }
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO reports (account_id, target_account_id, status_ids, uri, created_at)
			SELECT CAST(100000000000000000 + i % ?2 AS TEXT), CAST(100000000000000000 + ?2 + i % ?3 AS TEXT),
				json_array(CAST(500000000000000000 + i % ?4 AS TEXT)), 'https://kopje.bench/actor#reports/' || i, ?5
			FROM n`,
      reports,
      SHAPE.local,
      remote,
      statuses,
      now,
    );
    // The reports' admin.report notifications, to the first local account, with MAX_PUSH_BACKLOG pushes of them.
    const has = (table: string, column?: string) =>
      sql
        .exec(
          column === undefined
            ? "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
            : "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
          ...(column === undefined ? [table] : [table, column]),
        )
        .toArray().length > 0;
    const hasReportNotifications = has("notifications", "report_id");
    if (hasReportNotifications) {
      run(
        `INSERT INTO notifications (account_id, type, from_account_id, report_id, created_at)
				SELECT '100000000000000000', 'admin.report', account_id, id, ?1 FROM reports`,
        now,
      );
      run(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris) VALUES ('bench', 's', 'bench', 'urn:ietf:wg:oauth:2.0:oob')",
      );
      run(
        `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes)
				VALUES ('bench', 'access', 'bench', '100000000000000000', 'push')`,
      );
      run(
        `INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth)
				VALUES ('bench', 'https://push.bench/1', 'p', 'a')`,
      );
      run(
        `INSERT INTO push_deliveries (subscription_id, notification_id, next_attempt_at, updated_at)
				SELECT (SELECT id FROM push_subscriptions), id, 0, 0 FROM notifications WHERE report_id IS NOT NULL
				ORDER BY id LIMIT ?1`,
        Math.round(SHAPE.pushes * scale),
      );
    }
    // The moderation log: row i names report i (past the newest report for the last tenth) when i is even, else an
    // account.
    const moderationLog = has("admin_actions") ? Math.round(SHAPE.moderationLog * scale) : 0;
    if (moderationLog > 0) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO admin_actions (actor, action, target_type, target_id, created_at)
			SELECT 'access', CASE i % 2 WHEN 0 THEN 'resolve' ELSE 'suspend' END,
				CASE i % 2 WHEN 0 THEN 'Report' ELSE 'Account' END,
				CASE i % 2 WHEN 0 THEN CAST(CASE WHEN i > ?1 * 9 / 10 THEN ?2 + i ELSE i % ?2 + 1 END AS TEXT)
					ELSE CAST(100000000000000000 + i AS TEXT) END, ?3
			FROM n`,
        moderationLog,
        reports,
        now,
      );
    }
    // Local jobs: each local account's tokens, suspension and reach jobs in three generations, with a report bound.
    const hasLocalJobs = has("moderation_jobs");
    if (hasLocalJobs) {
      run(
        `INSERT INTO moderation_jobs (kind, account_id, generation, report_bound, phase)
			SELECT k.value, l.account_id, g.value, ?1, 'reports'
			FROM local_accounts l CROSS JOIN json_each('["tokens","suspension","reach"]') k
				CROSS JOIN json_each('[1,2,3]') g`,
        reports,
      );
    }
    const hasRemoteJobs = has("remote_moderation_jobs");
    const remoteJobs = Math.min(Math.round(SHAPE.remoteJobs * scale), accounts - SHAPE.local);
    const domainFanOut = Math.min(Math.round(SHAPE.domainFanOut * scale), accounts - SHAPE.local - remoteJobs);
    if (hasRemoteJobs) {
      // Remote jobs: account jobs of the first remote accounts with a bound, then the domain job's fan-out (mode
      // domain, no bound) over the next ones.
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 + ?2 - 1)
				INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, report_bound, phase)
				SELECT 'account', CAST(100000000000000000 + ?3 + i AS TEXT), CASE WHEN i < ?1 THEN 'account' ELSE 'domain' END,
					0, CASE WHEN i < ?1 THEN ?4 END, 'out'
				FROM n WHERE ?1 + ?2 > 0`,
        remoteJobs,
        domainFanOut,
        SHAPE.local,
        reports,
      );
      run(
        `INSERT OR IGNORE INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase)
				VALUES ('domain', '', 'domain', 0, 'clear')`,
      );
    }
    // Quotes: status 10i quotes status 10i + 1, in the states pending, accepted, rejected and revoked in turn.
    const hasQuotes =
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quotes'").toArray().length > 0;
    if (hasQuotes) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
				SELECT CAST(500000000000000000 + 10 * i AS TEXT), 'https://bench.example/s/' || (10 * i + 1),
					CAST(500000000000000000 + 10 * i + 1 AS TEXT), CAST(100000000000000000 + ?2 + (10 * i + 1) % ?3 AS TEXT),
					CASE i % 4 WHEN 0 THEN 'pending' WHEN 1 THEN 'accepted' WHEN 2 THEN 'rejected' ELSE 'revoked' END, ?4
				FROM n`,
        quotes,
        SHAPE.local,
        remote,
        now,
      );
    }
    // Local quotes (from 0039_quotes_local on): local status i (ids after the boosts' and media's ranges) by local
    // account i mod the local ones, public, unlisted, private and direct in turn, quotes status 7i mod the statuses in
    // the states pending, accepted, rejected, revoked and deleted in turn (a deleted one names no target; an accepted
    // one its own stamp, quotes_local_stamp being unique). The quoting status is withdrawn for the share
    // KOPJE_BENCH_WITHDRAWN_QUOTES (0, 0.5 or 1; default WITHDRAWN_QUOTES) of the rows, in alternate runs of 20.
    const hasLocalQuotes = hasQuotes && has("quotes", "local");
    if (hasLocalQuotes) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, created_at, withdrawn)
					SELECT CAST(900000000000000000 + i AS TEXT), 'https://kopje.bench/ap/statuses/' || i,
						CAST(100000000000000000 + i % ?2 AS TEXT),
						CASE i % 4 WHEN 0 THEN 'public' WHEN 1 THEN 'unlisted' WHEN 2 THEN 'private' ELSE 'direct' END,
						'<p>quote ' || i || '</p>', ?3, ?3, CASE WHEN (i / 20) % 2 < ?4 THEN 1 ELSE 0 END
					FROM n WHERE ?1 > 0`,
        localQuotes,
        SHAPE.local,
        now,
        withdrawnQuotes * 2,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, approval_uri, local,
						updated_at)
					SELECT CAST(900000000000000000 + i AS TEXT), 'https://bench.example/s/' || ((7 * i) % ?2),
						CASE WHEN i % 5 <> 4 THEN CAST(500000000000000000 + (7 * i) % ?2 AS TEXT) END,
						CASE WHEN i % 5 <> 4 THEN CAST(100000000000000000 + ?3 + ((7 * i) % ?2) % ?4 AS TEXT) END,
						CASE i % 5 WHEN 0 THEN 'pending' WHEN 1 THEN 'accepted' WHEN 2 THEN 'rejected' WHEN 3 THEN 'revoked'
							ELSE 'deleted' END,
						CASE WHEN i % 5 = 1 THEN 'https://bench.example/stamps/' || i END, 1, ?5
					FROM n WHERE ?1 > 0`,
        localQuotes,
        statuses,
        SHAPE.local,
        remote,
        now,
      );
    }
    // Favourites: favourite i is of status (7919 i) mod the statuses (7919 is prime to their number at full scale, so
    // each status once), by remote account i, in batches.
    for (let start = 0; start < favourites; start += batch) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT OR IGNORE INTO favourites (account_id, status_id, uri, created_at)
				SELECT CAST(100000000000000000 + ?3 + i % ?4 AS TEXT), CAST(500000000000000000 + (7919 * i) % ?5 AS TEXT),
					'https://d' || ((?3 + i % ?4) % ?7) || '.bench/likes/' || i, ?6
				FROM n`,
        start,
        Math.min(start + batch, favourites),
        SHAPE.local,
        remote,
        statuses,
        now,
        SHAPE.domains,
      );
    }
    // Boosts: boost i (ids after the statuses) is of status 10i + 3, by the remote account after its author, public
    // and unlisted in turn.
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, created_at, reblog_of_id)
			SELECT CAST(600000000000000000 + i AS TEXT), 'https://bench.example/b/' || i,
				CAST(100000000000000000 + ?2 + (10 * i + 4) % ?3 AS TEXT), CASE i % 2 WHEN 0 THEN 'public' ELSE 'unlisted' END,
				'', ?4, ?4, CAST(500000000000000000 + 10 * i + 3 AS TEXT)
			FROM n`,
      boosts,
      SHAPE.local,
      remote,
      now,
    );
    // Outbound activities: activity i by local account i mod the local ones, about status i, superseded when i is a
    // multiple of ten, in batches.
    for (let start = 0; start < outbound; start += batch) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO outbound_activities (account_id, body, object_uri, retracts, superseded, created_at)
				SELECT CAST(100000000000000000 + i % ?3 AS TEXT), '{"activity":{"type":"Create"}}',
					'https://bench.example/s/' || i, 0, i % 10 = 0, ?4
				FROM n`,
        start,
        Math.min(start + batch, outbound),
        SHAPE.local,
        Date.parse(now),
      );
    }
    // Follow answers: answer i by local account i mod the local ones, of remote account i's Follow, Accept and
    // Reject in turn, its id ending in i as 64 hex digits where production's ends in a SHA-256 (so the seed is the same
    // in every run).
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1),
			a(i, local, follower, follow) AS (SELECT i, 'https://kopje.bench/ap/users/l' || (i % ?2),
				'https://d' || ((?2 + i) % ?3) || '.bench/users/u' || (?2 + i),
				'https://d' || ((?2 + i) % ?3) || '.bench/users/u' || (?2 + i) || '#follows/' || i FROM n)
			INSERT INTO outbound_activities (account_id, body, object_uri, retracts, superseded, created_at)
			SELECT CAST(100000000000000000 + i % ?2 AS TEXT),
				json_object('activity', json_object('@context', 'https://www.w3.org/ns/activitystreams',
					'id', local || CASE i % 2 WHEN 0 THEN '#accepts' ELSE '#rejects' END || '/follows/' || printf('%064x', i),
					'type', CASE i % 2 WHEN 0 THEN 'Accept' ELSE 'Reject' END, 'actor', local,
					'object', json_object('id', follow, 'type', 'Follow', 'actor', follower, 'object', local)),
					'audience', json_object('followers', json('false'), 'accounts',
						json_array(CAST(100000000000000000 + ?2 + i AS TEXT)))),
				follow, i % 2, 0, ?4
			FROM a`,
      followAnswers,
      SHAPE.local,
      SHAPE.domains,
      Date.parse(now),
    );
    // Deliveries: a row of each outbound activity, to one of the 1,000 servers; the first SHAPE.active waiting, the
    // rest given up.
    for (let start = 0; start < outbound + followAnswers; start += batch) {
      run(
        `INSERT INTO deliveries (activity_id, account_id, inbox_url, lane, state, attempts, next_attempt_at,
					last_status, last_error, updated_at)
				SELECT id, account_id, 'https://d' || (id % ?3) || '.bench/inbox', 'https://d' || (id % ?3) || '.bench',
					CASE WHEN id <= ?4 THEN 'queued' ELSE 'gave_up' END, CASE WHEN id <= ?4 THEN 0 ELSE 15 END, ?5,
					CASE WHEN id <= ?4 THEN NULL ELSE 503 END, CASE WHEN id <= ?4 THEN NULL ELSE 'HTTP 503' END, ?5
				FROM outbound_activities WHERE id > ?1 AND id <= ?2`,
        start,
        start + batch,
        SHAPE.domains,
        SHAPE.active,
        Date.parse(now),
      );
    }
    // Media: attachment i (ids after the boosts) is of status 4i, by its author.
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO media_attachments (id, account_id, status_id, type, url, description, meta)
			SELECT CAST(700000000000000000 + i AS TEXT), CAST(100000000000000000 + ?2 + (4 * i) % ?3 AS TEXT),
				CAST(500000000000000000 + 4 * i AS TEXT), 'image', 'https://files.bench.example/m/' || i || '.png',
				'Media ' || i, '{"original":{"width":1200,"height":800},"small":{"width":640,"height":427}}'
			FROM n WHERE ?1 > 0`,
      media,
      SHAPE.local,
      remote,
    );
    // Earlier versions: edit i is of status 20i.
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO status_edits (status_id, content, created_at)
			SELECT CAST(500000000000000000 + 20 * i AS TEXT), '<p>status ' || (20 * i) || ', before</p>', ?2
			FROM n WHERE ?1 > 0`,
      edits,
      now,
    );
    // Instance domain blocks: block i of b<i>.bench, a suspend when i is a multiple of ten.
    const hasInstanceBlocks =
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'instance_domain_blocks'").toArray()
        .length > 0;
    if (hasInstanceBlocks) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO instance_domain_blocks (domain, severity, public_comment, created_at, updated_at)
				SELECT 'b' || i || '.bench', CASE WHEN i % 10 = 0 THEN 'suspend' ELSE 'noop' END, 'Block ' || i, ?2, ?2
				FROM n WHERE ?1 > 0`,
        instanceBlocks,
        now,
      );
    }
    // Status cards: attached card i on status 10i, pending card i on status 10i + 5.
    const hasCards =
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'status_cards'").toArray().length > 0;
    if (hasCards) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, description, provider_name, fetched_at)
				SELECT CAST(500000000000000000 + 10 * i AS TEXT), 'https://c' || (i % 1000) || '.bench/p/' || i, 1, 1,
					'Card ' || i, 'About card ' || i, 'Site ' || (i % 1000), 1
				FROM n WHERE ?1 > 0`,
        cards,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation)
				SELECT CAST(500000000000000000 + 10 * i + 5 AS TEXT), 'https://c' || (i % 1000) || '.bench/q/' || i, 1, 1, 1
				FROM n WHERE ?1 > 0`,
        pendingCards,
      );
      // From 0069_card_embeds on, the attached cards hold its columns: every tenth a video with its iframe, the
      // others links of 640 by 360.
      const hasEmbeds =
        sql.exec("SELECT 1 FROM pragma_table_info('status_cards') WHERE name = 'card_type'").toArray().length > 0;
      if (hasEmbeds) {
        run(
          `UPDATE status_cards SET width = 640, height = 360,
						card_type = CASE WHEN substr(status_id, -2, 1) = '0' THEN 2 ELSE 0 END,
						embed_src = CASE WHEN substr(status_id, -2, 1) = '0' THEN 'https://v.bench/e/' || status_id ELSE '' END,
						iframe_width = CASE WHEN substr(status_id, -2, 1) = '0' THEN 560 END,
						iframe_height = CASE WHEN substr(status_id, -2, 1) = '0' THEN 315 END
					WHERE fetched_at IS NOT NULL`,
        );
      }
    }
    // Featured hashtags (from 0025_remote_collections on, when featured_tags names any account): MAX_FEATURED_TAGS of
    // each account in turn from the first, local and remote, each named in its own order.
    const hasFeatured = at > MIGRATIONS.findIndex((m) => m.name === "0025_remote_collections");
    if (hasFeatured) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count, last_status_at)
				SELECT CAST(800000000000000000 + i AS TEXT), CAST(100000000000000000 + i / ?2 AS TEXT), 't' || (i % ?2),
					'T' || (i % ?2), i % 100, '2026-01-01T00:00:00.000Z'
				FROM n WHERE ?1 > 0`,
        featuredTags,
        MAX_FEATURED_TAGS,
      );
    }
    // Hashtag keys a single pass left (from 0057_trends on, when every table of a key exists; 0087 repairs them):
    // SHAPE.tagNames non-ASCII names, a status_tags row of each on SHAPE.tagRows statuses in turn; a key of a large
    // range (SHAPE.skewedRows statuses, in either spelling of 가) that every local account and SHAPE.skewedFeatures / 2
    // remote accounts feature and every local account follows in both spellings; trend_tags at its cap and
    // tag_trend_reviews at theirs, each name in both spellings.
    if (hasTagKeys) {
      // Of the names: stable Hangul syllables (no trigger), jamo L V T, Greek letters with U+0345 (α, η and ω
      // compose), Hebrew letters with their points out of class order, and one name at the input bound and one past it.
      run(`CREATE TABLE bench_tag_names (n INTEGER PRIMARY KEY, name TEXT NOT NULL)`);
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 3)
				INSERT INTO bench_tag_names (n, name)
				SELECT i, CASE
					WHEN i < ?1 / 2 THEN char(0xAC00 + i % 11172, 0xAC00 + i / 11172)
					WHEN i < ?1 / 2 + 1000 THEN char(0x1100 + (i - ?1 / 2) % 19, 0x1161 + (i - ?1 / 2) / 19 % 21,
						0x11A8 + (i - ?1 / 2) / 399)
					WHEN i < ?1 * 3 / 4 THEN char(0x3B1 + i % 25, 0x345) || i
					ELSE char(0x5D0 + i % 27, 0x5BC, 0x5B0) || i END
				FROM n`,
        SHAPE.tagNames,
      );
      run(
        `INSERT INTO bench_tag_names (n, name) VALUES
					(?1 - 2, replace(hex(zeroblob(149999)), '00', char(0x627)) || char(0x653)),
					(?1 - 1, replace(hex(zeroblob(150000)), '00', char(0x627)) || char(0x653))`,
        SHAPE.tagNames,
      );
      for (let start = 0; start < tagRows; start += batch) {
        run(
          `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO status_tags (status_id, name, public)
					SELECT CAST(500000000000000000 + i AS TEXT), (SELECT name FROM bench_tag_names WHERE n = i % ?3), 1 FROM n
					WHERE ?2 > ?1`,
          start,
          Math.min(start + batch, tagRows),
          SHAPE.tagNames,
        );
      }
      run("DROP TABLE bench_tag_names");
      run(
        `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
				INSERT INTO status_tags (status_id, name, public)
				SELECT CAST(500000000000000000 + i AS TEXT), CASE WHEN i % 2 = 0 THEN char(0x1100, 0x1161) ELSE char(0xAC00) END, 1
				FROM n WHERE ?2 > ?1`,
        tagRows,
        tagRows + skewedRows,
      );
      run(
        `INSERT INTO featured_tags (id, account_id, name, display_name)
				SELECT CAST(810000000000000000 + 2 * CAST(substr(account_id, 2) AS INTEGER) AS TEXT), account_id,
					char(0x1100, 0x1161), char(0x1100, 0x1161) FROM local_accounts
				UNION ALL SELECT CAST(810000000000000001 + 2 * CAST(substr(account_id, 2) AS INTEGER) AS TEXT), account_id,
					char(0xAC00), char(0xAC00) FROM local_accounts`,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO featured_tags (id, account_id, name, display_name)
				SELECT CAST(820000000000000000 + i AS TEXT), CAST(100000000000000000 + 20000 + i / 2 AS TEXT),
					CASE WHEN i % 2 = 0 THEN char(0x1100, 0x1161) ELSE char(0xAC00) END,
					CASE WHEN i % 2 = 0 THEN char(0x1100, 0x1161) ELSE char(0xAC00) END
				FROM n WHERE ?1 > 0`,
        skewedFeatures,
      );
      run(
        `INSERT INTO tag_follows (account_id, name)
				SELECT account_id, char(0x1100, 0x1161) FROM local_accounts UNION ALL SELECT account_id, char(0xAC00) FROM local_accounts`,
      );
      // Each name as its jamo L V and as the syllable they compose, with its number: MAX_TREND_TAGS / 2 trends and
      // MAX_TREND_REVIEWS / 2 reviews, each in both spellings.
      for (const [table, columns, values, rows] of [
        ["trend_tags", "name, score, max_score, max_score_at", `1, 2, '${now}'`, 250],
        ["tag_trend_reviews", "name, trendable, reviewed_at", `i % 2, '${now}'`, 10_000],
      ] as const) {
        run(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 / 2 - 1)
					INSERT INTO ${table} (${columns})
					SELECT char(0x1100 + i % 19, 0x1161 + i / 19 % 21) || i, ${values} FROM n
					UNION ALL SELECT char(0xAC00 + (i % 19 * 21 + i / 19 % 21) * 28) || i, ${values} FROM n`,
          rows,
        );
      }
    }
    // Inbound jobs: the deletion of status i, by its author, every other one done (kept JOB_RETENTION_MS).
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO inbound_jobs (kind, key, actor_uri, done_at, expires_at, created_at)
			SELECT 'delete', CAST(500000000000000000 + i AS TEXT), 'https://d' || (i % ?2) || '.bench/u/' || i,
				CASE WHEN i % 2 = 1 THEN ?3 END, CASE WHEN i % 2 = 1 THEN ?3 + 2592000000 END, ?3
			FROM n WHERE ?1 > 0`,
      inboundJobs,
      SHAPE.domains,
      Date.parse(now),
    );
    // Retractions: one by each of as many remote actors, of an id of its origin, expiring over the next 30 days
    // (RETRACTION_TTL_MS, 2,592,000,000 ms).
    run(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
			SELECT 'https://d' || (i % ?2) || '.bench/users/r' || i, 'https://d' || (i % ?2) || '.bench/statuses/' || i,
				?3 + i * (2592000000 / ?1)
			FROM n WHERE ?1 > 0`,
      retractions,
      SHAPE.domains,
      Date.parse(now),
    );
    // A policy of each local account, the rows 0095_notification_policy_bots tests its CHECK on.
    const hasPolicies = has("notification_policies");
    if (hasPolicies) {
      run("INSERT INTO notification_policies (account_id) SELECT account_id FROM local_accounts");
    }
    // The other job families (0084_family_job_attempts): stamp revocations, every other one done; local accounts'
    // domain blocks with their cleanups, notification request jobs from remote accounts, clears and dismissals.
    if (has("quote_revocations")) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending)
				SELECT 'https://d' || (i % ?2) || '.bench/stamps/' || i, 'https://d' || (i % ?2) || '.bench/users/u' || i,
					?3 + i, 1 - i % 2
				FROM n WHERE ?1 > 0`,
        revocations,
        SHAPE.domains,
        Date.parse(now),
      );
    }
    if (has("notification_dismissals")) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO domain_blocks (account_id, domain, created_at)
				SELECT CAST(100000000000000000 + i % ?2 AS TEXT), 'b' || i || '.bench', ?3 FROM n WHERE ?1 > 0`,
        familyJobs,
        SHAPE.local,
        now,
      );
      run(
        `INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at)
				SELECT id, ?1, ?2 FROM domain_blocks WHERE domain GLOB 'b*.bench'`,
        accounts,
        Date.parse(now),
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO notification_request_jobs (account_id, from_account_id, kind, cursor)
				SELECT CAST(100000000000000000 + i % ?2 AS TEXT), CAST(100000000000000000 + ?2 + i AS TEXT),
					CASE i % 2 WHEN 0 THEN 'accept' ELSE 'dismiss' END, ?3
				FROM n WHERE ?1 > 0`,
        familyJobs,
        SHAPE.local,
        notifications,
      );
      run(
        "INSERT INTO notification_clears (account_id, max_id) SELECT account_id, ?1 FROM local_accounts",
        notifications,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO notification_dismissals (account_id, group_key, max_id)
				SELECT CAST(100000000000000000 + i % ?2 AS TEXT), 'g' || i, ?3 FROM n WHERE ?1 > 0`,
        familyJobs,
        SHAPE.local,
        notifications,
      );
      // The values earlier builds wrote through JavaScript numbers, which 0084_family_job_attempts normalizes: every
      // other request job's cursor a REAL past INT64_MAX, the local reach jobs in their followers phase at a numeric
      // cursor, the suspension jobs' bound a REAL, and the domain fan-out's account jobs severing from 'accepted N'.
      run("UPDATE notification_request_jobs SET cursor = CAST('9223372036854775807' AS INTEGER) + 1 WHERE id % 2 = 0");
    }
    if (hasLocalJobs) {
      run(
        `UPDATE moderation_jobs SET phase = 'followers', state = '{"cursor":4611686018427389000}' WHERE kind = 'reach'`,
      );
      run(
        "UPDATE moderation_jobs SET follow_bound = CAST('9223372036854775807' AS INTEGER) + 1 WHERE kind = 'suspension'",
      );
    }
    if (hasRemoteJobs) {
      run(
        "UPDATE remote_moderation_jobs SET phase = 'in', cursor = 'accepted 4611686018427389000' WHERE kind = 'account' AND mode = 'domain'",
      );
    }
    // A full streaming journal (ids 1 to 4,097, a span of JOURNAL_SPAN), for a range that copies it.
    const fullJournal = last >= MIGRATIONS.findIndex((m) => m.name === "0056_announcements");
    if (fullJournal) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO stream_events (id, kind, subject, created_at)
				SELECT i, 'status', CAST(500000000000000000 + i AS TEXT), ?2 FROM n`,
        JOURNAL_SPAN + 1,
        now,
      );
    }
    // Values past their stored bounds, set while the migration that bounds them is still to apply.
    const pending = (migration: string) => at <= MIGRATIONS.findIndex((m) => m.name === migration);
    const filler = (n: number, char: string) => `replace(hex(zeroblob(${n / 2})), '0', ${char})`;
    if (pending("0049_instance_bounds")) {
      run(
        `INSERT OR REPLACE INTO instance_settings (name, value) VALUES
					('title', ${filler(2000, "'t'")}), ('description', ${filler(2000, "'d'")}),
					('contact_email', ${filler(300, "'e'")} || '@example.com'), ('rules', '[' || ${filler(70_000, "' '")} || ']'),
					('extended_description', ${filler(60_000, "'x'")}), ('privacy_policy', ${filler(60_000, "'p'")}),
					('terms_of_service', ${filler(60_000, "'s'")}), ('terms_of_service_effective_date', '2026-02-30'),
					('show_domain_blocks', 'everyone'), ('privacy_policy_updated_at', 'yesterday')`,
      );
      run("INSERT OR REPLACE INTO instance_settings (name, value) VALUES ('extended_description_updated_at', ' ')");
    }
    if (pending("0048_stored_bounds")) {
      run(
        `UPDATE statuses SET content = ${filler(140_000, "'x'")}, spoiler_text = CASE WHEN id < CAST(500000000000000000 + ?2 AS TEXT)
					THEN ${filler(400_000, "char(1)")} ELSE '' END
				WHERE id < CAST(500000000000000000 + ?1 AS TEXT) AND id >= '500000000000000000'`,
        SHAPE.longContent,
        SHAPE.longSpoilers,
      );
      run(
        `UPDATE accounts SET display_name = ${filler(3000, "'n'")},
					url = 'https://d.bench/u/' || ${filler(2192, "'x'")}
				WHERE id >= CAST(100000000000000000 + ?1 AS TEXT) AND id < CAST(100000000000000000 + ?1 + ?2 AS TEXT)`,
        SHAPE.local,
        SHAPE.longAccounts,
      );
      run(
        `UPDATE media_attachments SET url = 'https://f.bench/m/' || ${filler(2192, "'x'")},
					description = ${filler(12_000, "'d'")}
				WHERE id < CAST(700000000000000000 + ?1 AS TEXT)`,
        SHAPE.longMedia,
      );
    }
    const descriptionsPending = pending("0105_media_description_bytes");
    if (descriptionsPending) {
      run(
        `UPDATE media_attachments SET description = CASE WHEN id < CAST(700000000000000000 + ?1 + ?2 AS TEXT)
					THEN CAST(x'FF' || unhex(replace(hex(zeroblob(49999)), '00', '80')) AS TEXT) ELSE zeroblob(10000) END
				WHERE id >= CAST(700000000000000000 + ?1 AS TEXT) AND id < CAST(700000000000000000 + ?1 + ?2 + ?3 AS TEXT)`,
        SHAPE.longMedia,
        SHAPE.malformedDescriptions,
        SHAPE.blobDescriptions,
      );
    }
    // Each local account pins distinct statuses: at most as many as there are (a scaled run holds fewer).
    const localPins = Math.min(SHAPE.localPins, statuses);
    const pinsPending =
      pending("0089_pin_cap") && at > MIGRATIONS.findIndex((m) => m.name === "0025_remote_collections");
    if (pinsPending) {
      const remotePins = Math.min(SHAPE.pinningRemotes, accounts - SHAPE.local) * SHAPE.remotePins;
      for (let start = 0; start < remotePins; start += batch) {
        run(
          `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO status_pins (account_id, status_id, created_at)
					SELECT CAST(100000000000000000 + ?3 + i / ?4 AS TEXT), CAST(500000000000000000 + i % ?5 AS TEXT),
						strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-01', '-' || (i % ?4) || ' seconds')
					FROM n`,
          start,
          Math.min(start + batch, remotePins),
          SHAPE.local,
          SHAPE.remotePins,
          statuses,
        );
      }
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 * ?2 - 1)
				INSERT INTO status_pins (account_id, status_id, created_at)
				SELECT CAST(100000000000000000 + i / ?2 AS TEXT), CAST(500000000000000000 + i % ?3 AS TEXT),
					strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-01', '-' || i || ' seconds')
				FROM n`,
        SHAPE.local,
        localPins,
        statuses,
      );
    }
    // While 0096_remote_handles is pending: SHAPE.collectionSyncs syncs waiting, of the first remote accounts; and with
    // KOPJE_BENCH_SHARED_HANDLES = 0.1 one remote account in ten sharing the handle of the one before it (the address
    // the migration invalidates on it), each with a raw document of 2,000 bytes and the search_text accountSearchText
    // writes, and one in a thousand stored as '! <id>' naming the second row after it, which shares an address (the
    // collision its reserved-form pass fixes).
    const handlesPending = pending("0096_remote_handles");
    const collectionSyncs = Math.min(Math.round(SHAPE.collectionSyncs * scale), accounts - SHAPE.local);
    const replyWalks = Math.min(Math.round(SHAPE.replyWalks * scale), statuses);
    if (handlesPending && has("collection_syncs")) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO collection_syncs (account_id, due_at) SELECT CAST(100000000000000000 + ?2 + i AS TEXT), i FROM n`,
        collectionSyncs,
        SHAPE.local,
      );
    }
    // While 0101_pin_refresh is pending: MAX_REMOTE_PINS pending pins of each of the first remote accounts, as many
    // accounts as SHAPE.collectionSyncs, the rows it tests its CHECK on.
    const refreshPending = pending("0101_pin_refresh") && has("collection_pins_pending");
    if (refreshPending) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO collection_pins_pending (account_id, uri, pinned_at)
				SELECT CAST(100000000000000000 + ?2 + i / ?3 AS TEXT), 'https://d' || (i % ?4) || '.bench/statuses/p' || i, ?5
				FROM n WHERE ?1 > 0`,
        collectionSyncs * MAX_REMOTE_PINS,
        SHAPE.local,
        MAX_REMOTE_PINS,
        SHAPE.domains,
        now,
      );
    }
    // While 0106_reply_walk_debts is pending: SHAPE.replyWalks walks of the first statuses, the rows it tests its
    // CHECKs on and indexes: MAX_RUNNING_REFRESHES context walks running, each holding WALK_STATUSES nodes (its first
    // half done), and create walks waiting, each holding its root node.
    const walksPending = pending("0106_reply_walk_debts") && has("reply_walks");
    if (walksPending) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO reply_walks (status_id, kind, refresh_id, queued_at, due_at, next_seq, nodes)
				SELECT CAST(500000000000000000 + i AS TEXT), iif(i < ?2, 0, 1), iif(i < ?2, printf('%032x', i), NULL), ?3,
					iif(i < ?2, ?3, ?4), iif(i < ?2, ?5, 1), iif(i < ?2, ?5, 1)
				FROM n WHERE ?1 > 0`,
        replyWalks,
        Math.min(MAX_RUNNING_REFRESHES, replyWalks),
        Date.parse(now),
        CREATE_WALK_WAITING,
        WALK_STATUSES,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO reply_walk_nodes (status_id, uri, seq, state, valid)
				SELECT w.status_id,
					'https://bench.example/s/' || (CAST(w.status_id AS INTEGER) - 500000000000000000) || iif(n.i = 0, '', '/r' || n.i),
					n.i, iif(w.kind = 0 AND n.i < ?1 / 2, 1, 0), 1
				FROM reply_walks w JOIN n ON n.i < iif(w.kind = 0, ?1, 1)`,
        WALK_STATUSES,
      );
    }
    if (handlesPending && sharedHandles > 0) {
      run(
        `UPDATE accounts SET username = p.username, domain = p.domain,
					raw = json_object('id', accounts.uri, 'preferredUsername', p.username, 'summary', ${filler(2_000, "'x'")}),
					search_text = 'account ' || (CAST(accounts.id AS INTEGER) - 100000000000000000) || ' ' || lower(p.username)
						|| '@' || p.domain
				FROM accounts p
				WHERE accounts.domain IS NOT NULL AND (CAST(accounts.id AS INTEGER) - 100000000000000000 - ?1) % ?2 = 1
					AND p.id = CAST(CAST(accounts.id AS INTEGER) - 1 AS TEXT)`,
        SHAPE.local,
        Math.round(1 / sharedHandles),
      );
      run(
        `UPDATE accounts SET username = '! ' || CAST(CAST(id AS INTEGER) + 2 AS TEXT),
					search_text = 'account ' || (CAST(id AS INTEGER) - 100000000000000000) || ' ! '
						|| CAST(CAST(id AS INTEGER) + 2 AS TEXT) || '@' || domain
				WHERE domain IS NOT NULL AND (CAST(id AS INTEGER) - 100000000000000000 - ?1) % 1000 = 9
					AND CAST(id AS INTEGER) + 2 < 100000000000000000 + ?2`,
        SHAPE.local,
        accounts,
      );
    }
    // While 0109_scheduled_media_cap is pending: SHAPE.scheduled scheduled statuses of the local accounts in turn, each
    // holding four uploads of its account (ids from 750000000000000000), and the first SHAPE.heldPastStatuses holding
    // SHAPE.heldPast more each, at positions after the four (ids from 760000000000000000).
    const capPending = pending("0109_scheduled_media_cap") && has("scheduled_statuses");
    const scheduledCount = Math.round(SHAPE.scheduled * scale);
    const heldPastStatuses = Math.min(SHAPE.heldPastStatuses, scheduledCount);
    if (capPending) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params)
				SELECT CAST(650000000000000000 + i AS TEXT), CAST(100000000000000000 + i % ?2 AS TEXT),
					strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', '+' || i || ' minutes'), '{"text":"later"}'
				FROM n WHERE ?1 > 0`,
        scheduledCount,
        SHAPE.local,
      );
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 * 4 - 1)
				INSERT INTO media_attachments (id, account_id, scheduled_status_id, position, type, url, description, meta)
				SELECT CAST(750000000000000000 + i AS TEXT), CAST(100000000000000000 + (i / 4) % ?2 AS TEXT),
					CAST(650000000000000000 + i / 4 AS TEXT), i % 4, 'image', 'https://files.bench.example/h/' || i || '.png',
					'Held ' || i, '{"original":{"width":1200,"height":800},"small":{"width":640,"height":427}}'
				FROM n WHERE ?1 > 0`,
        scheduledCount,
        SHAPE.local,
      );
      const past = heldPastStatuses * SHAPE.heldPast;
      for (let start = 0; start < past; start += batch) {
        run(
          `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO media_attachments (id, account_id, scheduled_status_id, position, type, url, description, meta)
					SELECT CAST(760000000000000000 + i AS TEXT), CAST(100000000000000000 + (i / ?3) % ?4 AS TEXT),
						CAST(650000000000000000 + i / ?3 AS TEXT), 4 + i % ?3, 'image',
						'https://files.bench.example/p/' || i || '.png', 'Past ' || i,
						'{"original":{"width":1200,"height":800},"small":{"width":640,"height":427}}'
					FROM n`,
          start,
          Math.min(start + batch, past),
          SHAPE.heldPast,
          SHAPE.local,
        );
      }
    }
    // While 0120_tagged_collections is pending (from 0103_collections on): SHAPE.collectionsPerAccount remote
    // collections of each of the first remote accounts (ids from 880000000000000000), each url
    // https://<padding>.d<n>.bench/collections/<id> padded to 250 bytes and its uri on the same host,
    // /ap/users/<account id>/collections/<id>.
    const collectionsPending = pending("0120_tagged_collections") && has("collections");
    if (collectionsPending) {
      run(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1),
				c(i, id, account, tail) AS (SELECT i, CAST(880000000000000000 + i AS TEXT), CAST(100000000000000000 + ?2 + i / ?3 AS TEXT),
					'.d' || ((?2 + i / ?3) % ?4) || '.bench' FROM n WHERE ?1 > 0),
				h(i, id, account, host) AS (SELECT i, id, account,
					'https://' || substr(${filler(250, "'c'")}, 1, 229 - length(tail || id)) || tail FROM c)
				INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, url, created_at, updated_at)
				SELECT id, account, 0, 'Collection ' || i, 0, 1, host || '/ap/users/' || account || '/collections/' || id,
					host || '/collections/' || id, ?5, ?5
				FROM h`,
        remoteCollections,
        SHAPE.local,
        SHAPE.collectionsPerAccount,
        SHAPE.domains,
        now,
      );
    }
    const count = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
    // The held uploads past their scheduled status's first four, which 0109_scheduled_media_cap detaches.
    const heldPast = () =>
      count(
        `(SELECT row_number() OVER (PARTITION BY scheduled_status_id ORDER BY position, id) AS n
					FROM media_attachments WHERE scheduled_status_id IS NOT NULL) WHERE n > 4`,
      );
    // The pins past a local account's limit, which 0089_pin_cap deletes.
    const excessPins = () =>
      pinsPending
        ? count(
            `(SELECT account_id FROM status_pins GROUP BY account_id
							HAVING count(*) > iif((SELECT a.domain FROM accounts a WHERE a.id = status_pins.account_id) IS NULL, 5, 20))`,
          )
        : 0;
    // The descriptions that are not text or pass 40,000 bytes, which 0105_media_description_bytes rewrites, and the
    // malformed runs (0xFF and continuation bytes).
    const pastDescriptions = () =>
      count("media_attachments WHERE typeof(description) <> 'text' OR length(CAST(description AS BLOB)) > 40000");
    const MALFORMED_RUN = "hex(substr(CAST(description AS BLOB), 1, 2)) = 'FF80'";
    // The rows under the jamo spelling of 가, which 0087_tag_key_fixed_points renames.
    const jamoKeys = () => count("status_tags INDEXED BY status_tags_name WHERE name = char(0x1100, 0x1161)");
    // The directory's starting schema, read from the Store (0021_directory's indexes, 0060_account_moves' column), and
    // the directory rows seeded.
    const directorySchema =
      sql.exec("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'accounts_directory_new'").toArray()
        .length > 0;
    const movesSchema =
      sql.exec("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'moved_to_account_id'").toArray().length > 0;
    const seeded = {
      accounts: count("accounts"),
      directorySchema,
      movesSchema,
      discoverable: count("accounts WHERE discoverable = 1"),
      moved: movesSchema ? count("accounts WHERE moved_to_account_id IS NOT NULL") : 0,
      local: count("local_accounts"),
      follows: count("follows"),
      // The remote statuses (the local quoting statuses are counted with their quotes).
      statuses: count("statuses WHERE reblog_of_id IS NULL AND id < '900000000000000000'"),
      boosts: count("statuses WHERE reblog_of_id IS NOT NULL"),
      favourites: count("favourites"),
      mentions: count("status_mentions"),
      tags: count("status_tags"),
      notifications: count("notifications WHERE type <> 'admin.report'"),
      reports: count("reports"),
      retractions: count("inbound_retractions"),
      reportNotifications: hasReportNotifications ? count("notifications WHERE report_id IS NOT NULL") : 0,
      pushes: count("push_deliveries"),
      moderationLog: moderationLog > 0 ? count("admin_actions") : 0,
      localJobs: hasLocalJobs ? count("moderation_jobs") : 0,
      remoteJobs: hasRemoteJobs ? count("remote_moderation_jobs") : 0,
      quotes: hasQuotes ? count("quotes") : 0,
      localQuotes: hasLocalQuotes ? count("quotes WHERE local = 1") : 0,
      withdrawnQuotes: hasLocalQuotes
        ? count("quotes q WHERE q.local = 1 AND (SELECT s.withdrawn FROM statuses s WHERE s.id = q.status_id) = 1")
        : 0,
      outbound: count("outbound_activities"),
      deliveries: count("deliveries"),
      media: count("media_attachments"),
      edits: count("status_edits"),
      instanceBlocks: hasInstanceBlocks ? count("instance_domain_blocks") : 0,
      cards: hasCards ? count("status_cards WHERE fetched_at IS NOT NULL") : 0,
      pendingCards: hasCards ? count("status_cards WHERE fetched_at IS NULL") : 0,
      featuredTags: hasFeatured ? count("featured_tags") : 0,
      policies: hasPolicies ? count("notification_policies") : 0,
      inboundJobs: count("inbound_jobs"),
      revocations: has("quote_revocations") ? count("quote_revocations") : 0,
      familyJobs: [
        count("domain_block_cleanups"),
        count("notification_request_jobs"),
        count("notification_clears"),
        count("notification_dismissals"),
      ],
      journal: fullJournal ? count("stream_events") : 0,
      jamoKeys: jamoKeys(),
      pins: pinsPending ? count("status_pins") : 0,
      excessPins: excessPins(),
      pastDescriptions: descriptionsPending ? pastDescriptions() : 0,
      malformedDescriptions: descriptionsPending ? count(`media_attachments WHERE ${MALFORMED_RUN}`) : 0,
      scheduled: capPending ? count("scheduled_statuses") : 0,
      held: capPending ? count("media_attachments WHERE scheduled_status_id IS NOT NULL") : 0,
      heldPast: capPending ? heldPast() : 0,
      collectionSyncs: handlesPending && has("collection_syncs") ? count("collection_syncs") : 0,
      pendingPins: refreshPending ? count("collection_pins_pending") : 0,
      // The remote collections, and those whose url is 250 bytes and uri 278.
      collections: collectionsPending
        ? [
            count("collections WHERE local = 0"),
            count("collections WHERE length(CAST(url AS BLOB)) = 250 AND length(CAST(uri AS BLOB)) = 278"),
          ]
        : [0, 0],
      replyWalks: walksPending ? [count("reply_walks"), count("reply_walk_nodes")] : [0, 0],
      // The remote rows sharing an address with a row of lower rowid, and those in the reserved form.
      sharedHandles: handlesPending
        ? count(
            `accounts a WHERE a.domain IS NOT NULL AND EXISTS (SELECT 1 FROM accounts k INDEXED BY accounts_domain_username
							WHERE k.domain = a.domain AND lower(k.username) = lower(a.username) AND k.rowid < a.rowid)`,
          )
        : 0,
      reservedHandles: handlesPending
        ? count("accounts WHERE domain IS NOT NULL AND substr(username, 1, 2) = '! '")
        : 0,
    };
    expect(sql.exec("SELECT count(*) AS n FROM kopje_migrations").one().n).toBe(at);
    // KOPJE_BENCH_SEED_SNAPSHOT: the seed's summary and the digest of its rows, against
    // test/fixtures/bench-seed-snapshot.json's entry for the first file measured.
    const seedSnapshot = inject("benchSeedSnapshot") ? { seeded, tables: await seedDigest(sql) } : undefined;

    // The files, through the kernel, as an upgrade applies them: its steps, run back to back.
    // Date.now() moves only between I/O events: the clock is read across an await on each side (header).
    const timed = async <T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> => {
      await scheduler.wait(1);
      const started = Date.now();
      const value = await run();
      await scheduler.wait(1);
      return { value, ms: Date.now() - started - 1 };
    };
    const migrations = MIGRATIONS.slice(0, last + 1);
    const logs: Record<string, unknown>[] = [];
    const { value: result, ms } = await timed(() =>
      upgradeAll(testKernel(shifted, migrations, { log: (entry) => logs.push(entry) })),
    );
    const foreignKeyCheck = logs.find((entry) => entry.event === "kopje.store.upgrade.start")?.foreignKeyCheck;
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
    if (foreignKeyCheck !== "skipped") {
      return {
        seeded,
        measured: {
          result,
          ms,
          foreignKeyCheck,
          retryEstimateMs: ms,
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
          seedSnapshot,
        },
      };
    }
    // A marker-bearing upgrade after the files: a marker without a plan, as a retry leaves it, then the steps on a fresh
    // kernel, which find nothing pending and check every table.
    sql.exec(
      "INSERT INTO kopje_state (name, value) VALUES ('upgrade', ?)",
      JSON.stringify({ build: BUILD, bookmark: result.bookmark, at: 0, plan: null, step: null }),
    );
    const retryLogs: Record<string, unknown>[] = [];
    const { value: resumed, ms: resumedMs } = await timed(() =>
      upgradeAll(testKernel(shifted, migrations, { log: (entry) => retryLogs.push(entry) })),
    );
    // It took the marker's path: a check of every table, and the bookmark the marker kept.
    expect(resumed).toEqual({ ok: true, done: true, bookmark: result.bookmark, applied: [] });
    expect(retryLogs).toContainEqual(expect.objectContaining({ event: "kopje.store.upgrade.step", phase: "verify" }));
    await state.storage.deleteAlarm();
    return {
      seeded,
      measured: {
        result,
        ms,
        foreignKeyCheck,
        retryEstimateMs: ms + resumedMs,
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
        seedSnapshot,
      },
    };
  });
  if (measured.seedSnapshot !== undefined) {
    console.log(JSON.stringify({ from, seedSnapshot: measured.seedSnapshot }));
    const expected = (snapshots as Record<string, unknown>)[from];
    expect(expected, `a snapshot for ${from}`).toBeDefined();
    expect(measured.seedSnapshot).toEqual(expected);
  }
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
  const { ms, foreignKeyCheck, retryEstimateMs } = measured;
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
    }),
  );
  if (scale >= 1 && foreignKeyCheck === "skipped") {
    // The retry's whole-Store check reads every reference of the full store: a retry no slower than the upgrade
    // did not run it.
    expect(retryEstimateMs).toBeGreaterThan(ms);
  }
  // KOPJE_BENCH_REPORT_ONLY: CI judges the median of several runs against the budget (scripts/kopje-bench-range.sh).
  if (scale >= 1 && !inject("benchReportOnly")) {
    expect(ms).toBeLessThanOrEqual(budgetMs);
  }
}, 3_600_000);

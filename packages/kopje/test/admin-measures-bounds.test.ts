import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dashboardGranted } from "../src/domain/admin-domain-blocks";
import {
  adminMeasure,
  dayNumber,
  MEASURE_DAYS,
  MEASURE_DOMAINS,
  MEASURE_ROWS,
  type MeasureInput,
  measurePeriod,
  type MeasurePeriod,
  SERVED_MEASURES,
  type ServedMeasure,
  type WalkedMeasure,
  walkOf,
  walkSql,
} from "../src/domain/admin-measures";
import { ACTIVITY_LOGINS_SQL } from "../src/domain/instance-activity";
import {
  ANSWER_MAXIMUM,
  followed,
  followersOn,
  knownDomains,
  localAccounts,
  type Measure,
  measure,
  measureInput,
  MEASURES,
  padDomains,
  remoteAccountsOn,
  reportsOf,
  videosOf,
} from "./admin-measure-helpers";
import { bearer, json, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { observedSql, plannedRun, rowsRead, scansOf, type SqlRow, staleStatistics } from "./read-helpers";
import { world, type World } from "./remote-suspension-helpers";

// The measure walks' bounds (RES-7; domain/admin-measures.ts): each walk's cap on raw candidates, its plan under
// statistics older than the Store's growth, with no Bloom filter on follows, and the rows a measure and a whole request
// read at saturation against the approved budget.

const WALK = new RegExp(`LIMIT ${MEASURE_ROWS + 1}\\)`);
const LOGINS = /FROM activity_logins/;
const DAY_NS = 86_400_000_000_000n;

// The keys counted by a walk: all but active_users, which reads the login rows (ACTIVITY_LOGINS_SQL).
const WALKED = SERVED_MEASURES.filter((key): key is WalkedMeasure => key !== "active_users");

afterEach(() => {
  vi.useRealTimers();
});

const at = (date: string) => ({ date: dayNumber(date), ns: BigInt(dayNumber(date)) * DAY_NS });

function periodOf(start: string, end: string): MeasurePeriod {
  const period = measurePeriod(at(start), at(end), { axis: true });
  if (period === "too_long") {
    throw new Error("too long");
  }
  return period;
}

// The opcodes of a Bloom filter (FilterAdd, Filter) in the walk's statement as SQLite compiles it.
async function bloomOpcodes(w: World, key: WalkedMeasure, includeSubdomains: boolean): Promise<number> {
  return runInDurableObject(w.h.store, (_instance, state) => {
    const query = walkSql(walkOf(key, includeSubdomains));
    const params = ["d.example", includeSubdomains ? 1 : 0, "2026-10-01", "2026-10-02", 1];
    return state.storage.sql
      .exec<{ opcode: string }>(`EXPLAIN ${query}`, ...params)
      .toArray()
      .filter((row) => row.opcode === "FilterAdd" || row.opcode === "Filter").length;
  });
}

async function input(w: World, key: ServedMeasure, extra: Partial<MeasureInput> = {}) {
  return measureInput(w, { key, domain: "d.example", includeSubdomains: false, period: null, ...extra });
}

// The walk statement's rows read and the result.
async function walked(w: World, key: ServedMeasure, extra: Partial<MeasureInput> = {}) {
  const run = await plannedRun(w.h, WALK, adminMeasure, await input(w, key, extra));
  expect(run.plans).toHaveLength(1);
  return { result: run.result, rows: run.plans[0]!.rows, plan: run.plans[0]!.plan };
}

const tooMany = (rows: string) => ({ status: "ok", value: { status: "too_many", rows } });

// The tables a walk reads past its root, which no plan may scan.
const SEARCHED = ["f", "a", "follows", "accounts", "k", "m", "o", "st", "x"];

describe("the walks under stale statistics (RES-7)", () => {
  it("plan every walk by its index with no Bloom filter, its reads flat as unrelated rows grow", async () => {
    const w = await world();
    await localAccounts(w, 5, "2026-10-01T00:00:00.000Z");
    await followed(w, w.alice.id, 1, "d.example");
    await followersOn(w, w.alice.id, 1, "d.example");
    const base = await remoteAccountsOn(w, 1, "sub.d.example");
    await reportsOf(w, 1, w.alice.id, String(base + 1).padStart(18, "0"), "2026-10-01T00:00:00.000Z");
    // A cached video on sub.d.example, and one on an account after it, so the slot probe reads the next entry of
    // remote_media_account before the growth as after it.
    await remoteAccountsOn(w, 1, "later.example");
    await videosOf(w, "a.domain IN ('sub.d.example', 'later.example')");
    const capture = async () => {
      const out: Record<string, { rows: number; plan: string[]; bloom: number }> = {};
      for (const key of WALKED) {
        for (const includeSubdomains of [false, true]) {
          const run = await walked(w, key, { includeSubdomains, period: periodOf("2026-10-01", "2026-10-02") });
          out[`${key} ${includeSubdomains}`] = {
            rows: run.rows,
            plan: run.plan,
            bloom: await bloomOpcodes(w, key, includeSubdomains),
          };
        }
      }
      return out;
    };
    const { before, after } = await staleStatistics(w.h, {
      capture,
      // Rows no walk reads: remote accounts' follows of each other's domain (stored by an import), accounts on
      // another domain, and remote reporters' reports are not grown here (every report is a candidate).
      grow: async () => {
        const far = await remoteAccountsOn(w, 100_001, "far.example");
        await videosOf(w, "a.domain = 'far.example' AND CAST(a.id AS INTEGER) % 10 = 0");
        await sql(
          w.h.store,
          `INSERT INTO follows (account_id, target_account_id, state)
					SELECT a.id, b.id, 'accepted' FROM accounts a CROSS JOIN accounts b ON b.id = printf('%018d', CAST(a.id AS INTEGER) + 1)
					WHERE a.domain = 'far.example' AND a.id > printf('%018d', ?1) AND a.id < printf('%018d', ?1 + 100001)`,
          far,
        );
      },
    });
    for (const [name, run] of Object.entries(after)) {
      expect(run.bloom, name).toBe(0);
      expect(run.plan.join(" | "), name).not.toContain("BLOOM");
      // The tables are searched by key or by an index range; only the candidates' own roots are scanned.
      expect(scansOf(run.plan, SEARCHED), name).toEqual([]);
      // Each statement reads what it read before the growth, give or take the peers' one more domain.
      expect(run.rows, name).toBeLessThanOrEqual(before[name]!.rows + 4);
    }
  }, 120_000);

  it("cap instance_follows and instance_followers after a store grown past ANALYZE, which a Bloom filter would not", async () => {
    const w = await world();
    await localAccounts(w, 995, "2026-10-01T00:00:00.000Z");
    await followed(w, w.alice.id, 1, "d.example");
    await followersOn(w, w.alice.id, 1, "d.example");
    await sql(w.h.store, "ANALYZE");
    await followed(w, w.bob.id, 100_001, "big.example");
    await followersOn(w, w.bob.id, 100_001, "fans.example");
    // The hazard the follow walks avoid: through the partial index follows_accepted, whose state term culls the
    // join, SQLite builds a Bloom filter on follows when its statistics say the table is small, and the filter's
    // build loops over every follow before the cap. The walks use full indexes with no term on follows but the join.
    const partial = await runInDurableObject(w.h.store, (_instance, state) => {
      const query = `SELECT count(*) FROM (SELECT f.created_at FROM local_accounts l
				CROSS JOIN follows f INDEXED BY follows_accepted ON f.account_id = l.account_id AND f.state = 'accepted'
				CROSS JOIN accounts a ON a.id = f.target_account_id LIMIT ${MEASURE_ROWS + 1})`;
      const cursor = state.storage.sql.exec(query);
      cursor.toArray();
      const plan = state.storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).toArray();
      return { rows: cursor.rowsRead, plan: plan.map((row) => row.detail).join(" | ") };
    });
    expect(partial.plan).toContain("BLOOM FILTER ON f");
    expect(partial.rows).toBeGreaterThan(200_000);
    for (const key of ["instance_follows", "instance_followers"] as const) {
      const run = await walked(w, key);
      expect(run.result).toEqual(tooMany("follows"));
      expect(run.plan.join(" | ")).not.toContain("BLOOM");
      expect(await bloomOpcodes(w, key, false)).toBe(0);
      // Each local account's probe, then three rows per candidate (index entry and row, the other side by key,
      // the co-routine's row).
      expect(run.rows).toBeLessThanOrEqual(1_000 + 3 * (MEASURE_ROWS + 1));
    }
  }, 120_000);
});

describe("the walks stop at MEASURE_ROWS raw candidates", () => {
  it("new_users: the local accounts", async () => {
    const w = await world();
    await localAccounts(w, MEASURE_ROWS - 5, "2026-10-01T12:00:00.000Z");
    const period = periodOf("2026-10-01", "2026-10-02");
    expect((await walked(w, "new_users", { period })).result).toMatchObject({
      value: { status: "ok", measure: { total: MEASURE_ROWS - 5 } },
    });
    await localAccounts(w, 1, "2026-10-01T12:00:00.000Z");
    const beyond = await walked(w, "new_users", { period });
    expect(beyond.result).toEqual(tooMany("accounts"));
    await localAccounts(w, 5_000, "2026-10-01T12:00:00.000Z");
    expect((await walked(w, "new_users", { period })).rows).toBe(beyond.rows);
    expect(beyond.rows).toBeLessThanOrEqual(2 * (MEASURE_ROWS + 1));
  }, 120_000);

  it("reports: unresolved reports count toward resolved_reports, other domains toward instance_reports", async () => {
    const w = await world();
    const base = await remoteAccountsOn(w, 2, "d.example");
    const other = await remoteAccountsOn(w, 1, "other.example");
    const id = (n: number) => String(n).padStart(18, "0");
    await reportsOf(w, MEASURE_ROWS - 2, w.alice.id, id(other + 1), "2026-10-01T12:00:00.000Z");
    await reportsOf(w, 2, w.alice.id, id(base + 1), "2026-10-01T12:00:00.000Z", "2026-10-01T13:00:00.000Z");
    const period = periodOf("2026-10-01", "2026-10-02");
    const totals = async () =>
      Promise.all(
        (["opened_reports", "resolved_reports", "instance_reports"] as const).map(
          async (key) => (await walked(w, key, { period })).result,
        ),
      );
    expect(await totals()).toMatchObject([
      { value: { measure: { total: MEASURE_ROWS } } },
      { value: { measure: { total: 2 } } },
      { value: { measure: { total: 2 } } },
    ]);
    await reportsOf(w, 1, w.alice.id, w.bob.id, "2026-10-01T12:00:00.000Z");
    expect(await totals()).toEqual([tooMany("reports"), tooMany("reports"), tooMany("reports")]);
    const rows = (await walked(w, "instance_reports", { period })).rows;
    await reportsOf(w, 5_000, w.alice.id, w.bob.id, "2026-10-01T12:00:00.000Z");
    expect((await walked(w, "instance_reports", { period })).rows).toBe(rows);
    expect(rows).toBeLessThanOrEqual(3 * (MEASURE_ROWS + 1));
  }, 120_000);

  it("instance_accounts: deleted accounts are candidates; subdomains share one cap", async () => {
    const w = await world();
    const base = await remoteAccountsOn(w, MEASURE_ROWS, "d.example");
    await sql(
      w.h.store,
      "UPDATE accounts SET deleted_at = '2026-10-01T00:00:00.000Z' WHERE domain = 'd.example' AND id <> ?",
      String(base + 1).padStart(18, "0"),
    );
    expect((await walked(w, "instance_accounts")).result).toMatchObject({ value: { measure: { total: 1 } } });
    await remoteAccountsOn(w, 1, "d.example");
    await sql(
      w.h.store,
      "UPDATE accounts SET deleted_at = '2026-10-01T00:00:00.000Z' WHERE domain = 'd.example' AND deleted_at IS NULL AND id <> ?",
      String(base + 1).padStart(18, "0"),
    );
    expect((await walked(w, "instance_accounts")).result).toEqual(tooMany("accounts"));
    // Under several domains: each under the cap, together past it.
    await remoteAccountsOn(w, MEASURE_ROWS / 2, "a.e.example");
    await remoteAccountsOn(w, MEASURE_ROWS / 2, "b.e.example");
    const e = { domain: "e.example", includeSubdomains: true };
    expect((await walked(w, "instance_accounts", e)).result).toMatchObject({
      value: { measure: { total: MEASURE_ROWS } },
    });
    expect((await walked(w, "instance_accounts", { domain: "a.e.example" })).result).toMatchObject({
      value: { measure: { total: MEASURE_ROWS / 2 } },
    });
    await remoteAccountsOn(w, 1, "c.e.example");
    expect((await walked(w, "instance_accounts", e)).result).toEqual(tooMany("accounts"));
  }, 120_000);

  it(`instance_accounts: the skip-scan visits at most ${MEASURE_DOMAINS} domains, matching or not`, async () => {
    const w = await world();
    await remoteAccountsOn(w, 1, "d.example");
    const known = () => knownDomains(w);
    const pad = (n: number) => padDomains(w, n);
    await pad(MEASURE_DOMAINS - (await known()));
    expect(await known()).toBe(MEASURE_DOMAINS);
    const sub = { includeSubdomains: true };
    const atCap = await walked(w, "instance_accounts", sub);
    expect(atCap.result).toMatchObject({ value: { measure: { total: 1 } } });
    await pad(1);
    const beyond = await walked(w, "instance_accounts", sub);
    expect(beyond.result).toEqual(tooMany("domains"));
    expect(
      await measure(w, {
        keys: ["instance_accounts"],
        instance_accounts: { domain: "d.example", include_subdomains: true },
      }),
    ).toEqual({
      status: 422,
      body: { error: `too many domains to search (more than ${MEASURE_DOMAINS}); the total is not known` },
    });
    await pad(5_000);
    expect((await walked(w, "instance_accounts", sub)).rows).toBe(beyond.rows);
    // The exact domain reads its own range only.
    expect((await walked(w, "instance_accounts")).rows).toBeLessThan(10);
  }, 120_000);

  it("instance_media_attachments: accounts without a file are candidates", async () => {
    const w = await world();
    await remoteAccountsOn(w, 30_000, "d.example");
    const beyond = await walked(w, "instance_media_attachments");
    expect(beyond.result).toEqual(tooMany("media"));
    expect(beyond.rows).toBeLessThanOrEqual(WALK_ROWS.instance_media_attachments);
    await remoteAccountsOn(w, 5_000, "d.example");
    expect((await walked(w, "instance_media_attachments")).rows).toBe(beyond.rows);
  }, 120_000);

  it("instance_followers: pending requests are candidates", async () => {
    const w = await world();
    await followersOn(w, w.alice.id, MEASURE_ROWS - 1, "d.example");
    await followersOn(w, w.bob.id, 1, "d.example", "pending");
    expect((await walked(w, "instance_followers")).result).toMatchObject({
      value: { measure: { total: MEASURE_ROWS - 1 } },
    });
    await followersOn(w, w.carol.id, 1, "other.example", "pending");
    expect((await walked(w, "instance_followers")).result).toEqual(tooMany("follows"));
    expect(await measure(w, { keys: ["instance_followers"], instance_followers: { domain: "d.example" } })).toEqual({
      status: 422,
      body: { error: `too many follows to count (more than ${MEASURE_ROWS}); the total is not known` },
    });
  }, 120_000);
});

// ---- The rows a measure and a request read at saturation.

// The deployment assumption the OAuth admin's match rests on (admin-authority.ts oauthAdmin), approved for this bound.
const LOCALS = 1_000;
// The approved rows-read budgets: one measure key, and one whole request.
const KEY_BUDGET = 200_000;
const REQUEST_BUDGET = 700_000;

// The rows each key reads at most, from the constants: the handler's authorization and the operation's (each the
// token, the admin_email row, every local account and the one match's account by key: AUTH; two or more matches
// refuse the request before any walk), and the walk: per candidate the co-routine's row and each row it reads (a
// follow walk's follow and other side, a report's target; the media walk's account, its slot and the next entry of
// remote_media_account, which its equality probe reads past the account's slots, so a candidate reads most when its
// account has one slot, then the object, the still and the attachment row, which a slot of another kind does not
// read); a follow walk also reads each local account and its probe, empty or not; the skip-scan reads each domain's
// index entry and queue row, and the queue twice more (the matched domains and the domain count), and each matched
// domain's range of accounts_domain_username reads the entry that ends it. The grouped buckets are not rows read.
// active_users reads one range of the activity_logins primary key: each candidate row it returns, at most
// MEASURE_ROWS + 1 by its LIMIT (more than MEASURE_ROWS candidates refuse), or fewer and the entry that ends the range,
// which is read but is not a candidate. Each MEASURE_ROWS + 1: a walk reads one candidate past its cap,
// and MEASURE_DOMAINS + 1 bounds the domains.
const AUTH = LOCALS + 9;
const R = MEASURE_ROWS + 1;
const D = MEASURE_DOMAINS + 1;
const WALK_ROWS: Record<ServedMeasure, number> = {
  active_users: R,
  new_users: 2 * Math.min(LOCALS, R),
  opened_reports: 2 * R,
  resolved_reports: 2 * R,
  instance_reports: 3 * R,
  instance_accounts: 2 * R + 5 * D,
  instance_follows: 2 * LOCALS + 3 * R,
  instance_followers: 2 * LOCALS + 3 * R,
  instance_media_attachments: 7 * R + 5 * D,
};
const keyMaximum = (key: ServedMeasure) => 2 * AUTH + WALK_ROWS[key];
// A request of all nine keys: the handler's authorization once, each operation's own and its walk.
const requestMaximum = AUTH + SERVED_MEASURES.reduce((sum, key) => sum + AUTH + WALK_ROWS[key], 0);

// The buckets one walk returns at most: the days between the windows' ends and the axis', and 'skip', 'undated',
// 'bad', 'out' and 'domains'. An axis of at most MEASURE_DAYS steps spans less than MEASURE_DAYS days, the dates as
// written lie within a day of their instants, and the previous window starts at most MEASURE_DAYS + 1 days before the
// start date: at most 2 * MEASURE_DAYS + 5 days, so 2 * MEASURE_DAYS + 10 buckets.
const GROUPS_MAX = 2 * MEASURE_DAYS + 10;
// Each bucket as it leaves SQLite: its name (at most 10 UTF-8 bytes, a four-digit-year date) and two integers, three
// for a value walk (its sum `s`).
const BUCKET_BYTES = 10 + 3 * 8;
const WALK_BYTES_MAX = GROUPS_MAX * BUCKET_BYTES;

const bucketBytes = (rows: readonly SqlRow[]) =>
  rows.reduce((sum, row) => sum + new TextEncoder().encode(row.bucket as string).length + ("s" in row ? 3 : 2) * 8, 0);

// The login rows active_users returns at most, as they leave SQLite: MEASURE_ROWS + 1 of a 10-byte day and an 18-byte
// account id (the CHECKs of migration 0072_activity_tracking).
const LOGIN_BYTES_MAX = R * (10 + 18);

const loginBytes = (rows: readonly SqlRow[]) =>
  rows.reduce(
    (sum, row) =>
      sum +
      new TextEncoder().encode(row.day as string).length +
      new TextEncoder().encode(row.account_id as string).length,
    0,
  );

// The rows the login statement returns, as they leave SQLite, and the result.
async function loginsOf(w: World, given: Awaited<ReturnType<typeof input>>) {
  return runInDurableObject(w.h.store, (_instance, state) => {
    const rows: SqlRow[] = [];
    const result = adminMeasure.run(
      observedSql(state.storage.sql, (seen, query) => {
        if (LOGINS.test(query)) {
          rows.push(...seen);
        }
      }),
      given,
    );
    return { rows, result };
  });
}

// The rows the walk statement returns, as they leave SQLite, and the result.
async function bucketsOf(w: World, given: Awaited<ReturnType<typeof input>>) {
  return runInDurableObject(w.h.store, (_instance, state) => {
    const rows: SqlRow[] = [];
    const result = adminMeasure.run(
      observedSql(state.storage.sql, (seen, query) => {
        if (WALK.test(query)) {
          rows.push(...seen);
        }
      }),
      given,
    );
    return { rows, result };
  });
}

describe("the rows a measure reads", () => {
  it("derive each maximum from the constants within the approved budgets", () => {
    for (const key of SERVED_MEASURES) {
      expect(keyMaximum(key), key).toBeLessThanOrEqual(KEY_BUDGET);
    }
    expect(keyMaximum("instance_accounts")).toBe(92_025);
    expect(keyMaximum("instance_media_attachments")).toBe(192_030);
    expect(keyMaximum("active_users")).toBe(22_019);
    expect(requestMaximum).toBe(576_123);
    expect(LOGIN_BYTES_MAX).toBe(560_028);
    expect(requestMaximum).toBeLessThanOrEqual(REQUEST_BUDGET);
  });

  it(`read at most each key's maximum with ${LOCALS} local accounts, every walk saturated after ANALYZE`, async () => {
    const w = await world();
    // A small populated store, analyzed, then grown to saturation: the statistics are older than the Store.
    const seeded = await remoteAccountsOn(w, 1, "m.example");
    await videosOf(w, "a.domain = 'm.example'");
    await followed(w, w.alice.id, 1, "targets.example");
    await followersOn(w, w.alice.id, 1, "fans.example");
    const reported = await remoteAccountsOn(w, 1, "reported.example");
    const target = String(reported + 1).padStart(18, "0");
    await reportsOf(w, 1, w.alice.id, target, "2026-01-01T00:00:00.000Z");
    await sql(w.h.store, "INSERT INTO activity_logins (day, account_id) VALUES ('2026-05-01', '299999999999999999')");
    await sql(w.h.store, "ANALYZE");
    await localAccounts(w, LOCALS - 5, "2026-10-01T00:00:00.000Z");
    // The walks' candidates, each at MEASURE_ROWS: accounts on m.example and its subdomains (below), follows of
    // targets.example, followers on fans.example, reports of reported.example.
    const locals = (await sql<{ id: string }>(w.h.store, "SELECT account_id AS id FROM local_accounts")).map(
      (r) => r.id,
    );
    const share = Math.ceil(MEASURE_ROWS / locals.length);
    let left = MEASURE_ROWS - 1;
    for (const local of locals) {
      const n = Math.min(share, left);
      if (n === 0) {
        break;
      }
      await followed(w, local, n, "targets.example");
      await followersOn(w, local, n, "fans.example");
      left -= n;
    }
    await reportsOf(w, MEASURE_ROWS - 1, w.alice.id, target, "2026-01-01T00:00:00.000Z");
    // active_users' login rows: MEASURE_ROWS in the 174 days of the window (2025-10-01 to 2026-10-01) kept at NOW
    // (2026-04-11 to 2026-10-13), the seeded one included; 1,000 in the window before the kept days, which the read
    // never reaches; and some after the window, the first of which ends the range.
    await sql(
      w.h.store,
      `WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < ?1 - 1)
			INSERT INTO activity_logins (day, account_id)
			SELECT date('2026-04-11', '+' || (k % 174) || ' days'), printf('%018d', 300000000000000000 + k / 174) FROM n`,
      MEASURE_ROWS - 1,
    );
    await sql(
      w.h.store,
      `WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < 999)
			INSERT INTO activity_logins (day, account_id)
			SELECT date('2026-04-01', '+' || (k % 10) || ' days'), printf('%018d', 400000000000000000 + k) FROM n
			UNION ALL SELECT date('2026-10-02', '+' || (k % 3) || ' days'), printf('%018d', 500000000000000000 + k) FROM n`,
    ); // The domains the skip-scan visits: MEASURE_DOMAINS in all, every one but the follow and report walks' domains a
    // subdomain of m.example whose name is 1,000 bytes (an import's: accounts.domain has no byte bound), each with one
    // account, so the subdomain walks read one range of accounts_domain_username for each, and m.example the rest of
    // MEASURE_ROWS accounts.
    const subdomains = MEASURE_DOMAINS - (await knownDomains(w));
    await sql(
      w.h.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain)
			SELECT printf('%018d', 8000000000000 + i), 'https://p' || i || '.m.example/u', 'u',
				substr(printf('%05d', i) || printf('%.1000c', 'p'), 1, 990) || '.m.example' FROM n`,
      subdomains,
    );
    await remoteAccountsOn(w, MEASURE_ROWS - 1 - subdomains, "m.example");
    const matched = "(a.domain = 'm.example' OR a.domain GLOB '*.m.example')";
    expect((await sql<{ n: number }>(w.h.store, `SELECT count(*) AS n FROM accounts a WHERE ${matched}`))[0]!.n).toBe(
      MEASURE_ROWS,
    );
    expect(
      (await sql<{ n: number }>(w.h.store, `SELECT count(DISTINCT domain) AS n FROM accounts a WHERE ${matched}`))[0]!
        .n,
    ).toBeGreaterThan(MEASURE_DOMAINS - 10);
    // Each other account of m.example and its subdomains with a stored video, its queued still and its attachment row:
    // MEASURE_ROWS media candidates, each reading every row of the walk.
    await videosOf(w, `${matched} AND a.id <> ?1`, String(seeded + 1).padStart(18, "0"));
    expect(
      (await sql<{ n: number }>(w.h.store, "SELECT count(*) AS n FROM remote_media_stills WHERE state = 'queued'"))[0]!
        .n,
    ).toBe(MEASURE_ROWS);
    // Every time the walks read at its bound (24 bytes, the ISO form), over 800 days so every bucket day is used.
    const spread = (table: string, column: string, where = "1") =>
      sql(
        w.h.store,
        `UPDATE ${table} SET ${column} = strftime('%Y-%m-%dT%H:%M:%fZ', '2025-01-01', '+' || (rowid % 800) || ' days',
					'+' || (rowid % 86400) || ' seconds', '+0.' || printf('%03d', rowid % 1000) || ' seconds')
				WHERE ${where}`,
      );
    await spread("reports", "created_at");
    await spread("reports", "action_taken_at", "rowid % 2 = 0");
    await spread("follows", "created_at");
    await spread("accounts", "created_at", "domain IS NOT NULL");
    await spread("local_accounts", "created_at");
    await spread("media_attachments", "created_at");
    expect(
      await sql(
        w.h.store,
        `SELECT 1 FROM follows WHERE length(CAST(created_at AS BLOB)) <> 24
				UNION ALL SELECT 1 FROM reports WHERE length(CAST(created_at AS BLOB)) <> 24`,
      ),
    ).toEqual([]);
    expect(await knownDomains(w)).toBe(MEASURE_DOMAINS);
    const start = "2025-10-01";
    const end = "2026-10-01";
    const period = periodOf(start, end);
    expect(period.axis).toHaveLength(MEASURE_DAYS);
    const domains: Record<string, string> = {
      instance_accounts: "m.example",
      instance_follows: "targets.example",
      instance_followers: "fans.example",
      instance_reports: "reported.example",
      instance_media_attachments: "m.example",
    };
    // The kept days are judged at NOW: inputOf's storeNow, and the Store's clock for the request below.
    const inputOf = async (key: ServedMeasure) =>
      input(w, key, { domain: domains[key] ?? null, includeSubdomains: true, period });
    const credential = (await inputOf("new_users")).credential;
    const handlerAuth = await rowsRead(w.h, dashboardGranted, { credential });
    expect(handlerAuth).toBeGreaterThan(LOCALS);
    expect(handlerAuth).toBeLessThanOrEqual(AUTH);
    const figures: Record<string, number> = {};
    let request = handlerAuth;
    for (const key of SERVED_MEASURES) {
      // The production statement's plan under the stale statistics, and its rows.
      const run = await plannedRun(w.h, key === "active_users" ? LOGINS : WALK, adminMeasure, await inputOf(key));
      expect(run.plans, key).toHaveLength(1);
      for (const plan of run.plans) {
        expect(plan.plan.join(" | "), key).not.toContain("BLOOM");
        expect(scansOf(plan.plan, [...SEARCHED, "activity_logins"]), key).toEqual([]);
      }
      const operation = await rowsRead(w.h, adminMeasure, await inputOf(key));
      if (key === "active_users") {
        // Not a walk: one range of the primary key, its rows returned to the Store's code (no buckets).
        expect(run.plans[0]!.query).toBe(ACTIVITY_LOGINS_SQL);
        expect(run.plans[0]!.plan).toEqual(["SEARCH activity_logins USING PRIMARY KEY (day>? AND day<?)"]);
        const out = await loginsOf(w, await inputOf(key));
        expect(out.result).toMatchObject({ value: { status: "ok", measure: { data: { length: MEASURE_DAYS } } } });
        expect(out.rows).toHaveLength(MEASURE_ROWS);
        expect(out.rows.length).toBeLessThanOrEqual(R);
        expect(loginBytes(out.rows)).toBeLessThanOrEqual(LOGIN_BYTES_MAX);
        figures.loginRows = run.plans[0]!.rows;
      } else {
        const out = await bucketsOf(w, await inputOf(key));
        expect(out.result, key).toMatchObject({ status: "ok", value: { status: "ok" } });
        expect(out.rows.length, key).toBeLessThanOrEqual(GROUPS_MAX);
        expect(bucketBytes(out.rows), key).toBeLessThanOrEqual(WALK_BYTES_MAX);
      }
      figures[key] = handlerAuth + operation;
      request += operation;
      expect(figures[key], key).toBeLessThanOrEqual(keyMaximum(key));
    }
    // The saturated walks read their maxima but the one candidate past the cap: the fixture is at the bound.
    for (const key of SERVED_MEASURES.filter((key) => key !== "new_users")) {
      expect(figures[key], key).toBeGreaterThan(keyMaximum(key) - 100);
    }
    expect(request).toBeLessThanOrEqual(requestMaximum);
    // The request itself: all nine keys, each computed once, at the Store's clock NOW.
    const body: Record<string, unknown> = { keys: [...SERVED_MEASURES], start_at: start, end_at: end };
    for (const [key, domain] of Object.entries(domains)) {
      body[key] = { domain, include_subdomains: true };
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const response = await w.h.request(MEASURES, bearer(w.admin, json(body)));
    const text = await response.text();
    expect(response.status, text.slice(0, 200)).toBe(200);
    const answered = JSON.parse(text) as Measure[];
    expect(answered.map((m) => [m.key, m.data.length])).toEqual(SERVED_MEASURES.map((key) => [key, MEASURE_DAYS]));
    expect(answered[0]).toMatchObject({ key: "active_users", total: String(Math.ceil((MEASURE_ROWS - 1) / 174) + 1) });
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(ANSWER_MAXIMUM);
  }, 300_000);

  it("keep the buckets within GROUPS_MAX at the first and last measurable years", async () => {
    const w = await world();
    // A local account on each of 1,100 days from 1582-01-01 and from 9996-06-01 (to 9999-06-04).
    for (const from of ["1582-01-01", "9996-06-01"]) {
      await localAccounts(w, 1_100, `${from}T00:00:00.000Z`);
    }
    await sql(
      w.h.store,
      `UPDATE local_accounts SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', substr(created_at, 1, 10),
				'+' || (rowid % 1100) || ' days')
			WHERE created_at < '2000' OR created_at >= '9000'`,
    );
    for (const [start, end] of [
      ["1583-01-02", "1584-01-01"],
      ["9998-01-01", "9998-12-31"],
    ] as const) {
      const period = periodOf(start, end);
      expect(period.axis).toHaveLength(365);
      const out = await bucketsOf(w, await input(w, "new_users", { period }));
      expect(out.result).toMatchObject({ value: { status: "ok" } });
      expect(out.rows.length).toBeGreaterThan(MEASURE_DAYS);
      expect(out.rows.length).toBeLessThanOrEqual(GROUPS_MAX);
      expect(bucketBytes(out.rows)).toBeLessThanOrEqual(WALK_BYTES_MAX);
      expect(out.rows.every((row) => /^(\d{4}-\d{2}-\d{2}|skip|undated|bad|out)$/.test(row.bucket as string))).toBe(
        true,
      );
    }
  }, 120_000);
});

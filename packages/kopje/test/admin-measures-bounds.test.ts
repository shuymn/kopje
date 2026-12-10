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
  measureResponse,
  padDomains,
  remoteAccountsOn,
  reportsOf,
  videosOf,
} from "./admin-measure-helpers";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { storeClock } from "./helpers";
import { observedSql, plannedRun, rowsRead, scansOf, type SqlRow, staleStatistics } from "./read-helpers";
import { world, type World } from "./remote-suspension-helpers";

// RES-7: the measure walks' bounds (domain/admin-measures.ts): caps, plans under stale statistics, rows at saturation.

const WALK = new RegExp(`LIMIT ${MEASURE_ROWS + 1}\\)`);
const LOGINS = /FROM activity_logins/;
const DAY_NS = 86_400_000_000_000n;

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

async function walked(w: World, key: ServedMeasure, extra: Partial<MeasureInput> = {}) {
  const run = await plannedRun(w.h, WALK, adminMeasure, await input(w, key, extra));
  expect(run.plans).toHaveLength(1);
  return { result: run.result, rows: run.plans[0]!.rows, plan: run.plans[0]!.plan };
}

const tooMany = (rows: string) => ({ status: "ok", value: { status: "too_many", rows } });

const SEARCHED = ["f", "a", "follows", "accounts", "k", "m", "o", "st", "x"];

describe("the walks under stale statistics (RES-7)", () => {
  it("plan every walk by its index with no Bloom filter, its reads flat as unrelated rows grow", async () => {
    const w = await world();
    await localAccounts(w, 5, "2026-10-01T00:00:00.000Z");
    await followed(w, w.alice.id, 1, "d.example");
    await followersOn(w, w.alice.id, 1, "d.example");
    const base = await remoteAccountsOn(w, 1, "sub.d.example");
    await reportsOf(w, 1, w.alice.id, String(base + 1).padStart(18, "0"), "2026-10-01T00:00:00.000Z");
    // A cached video after it, so the slot probe reads the next entry of remote_media_account before and after growth.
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
      expect(scansOf(run.plan, SEARCHED), name).toEqual([]);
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
    // SQLite builds a Bloom filter on follows through the partial index follows_accepted when statistics call the table
    // small, and the build loops over every follow before the cap; the walks use full indexes.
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
      // Each local account's probe, then three rows per candidate (index entry, row, other side, co-routine row).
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

// The deployment assumption the OAuth admin's match rests on (admin-authority.ts oauthAdmin), approved for this bound.
const LOCALS = 1_000;
const KEY_BUDGET = 200_000;
const REQUEST_BUDGET = 700_000;

// Each key's most rows: the authorization (AUTH: the token, admin_email, every local account and the match by key),
// and the walk's rows per candidate one past the cap (R) and per domain (D) for the skip-scan. active_users reads one
// primary-key range of at most R rows.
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
const requestMaximum = AUTH + SERVED_MEASURES.reduce((sum, key) => sum + AUTH + WALK_ROWS[key], 0);

// The days between the windows' ends and the axis' (at most 2 * MEASURE_DAYS + 5), and five named buckets.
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

async function rowsOf(w: World, pattern: RegExp, given: Awaited<ReturnType<typeof input>>) {
  return runInDurableObject(w.h.store, (_instance, state) => {
    const rows: SqlRow[] = [];
    const result = adminMeasure.run(
      observedSql(state.storage.sql, (seen, query) => {
        if (pattern.test(query)) {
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
    // MEASURE_ROWS logins in the kept days, 1,000 before them that the read never reaches, and some after the window.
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
    );
    // MEASURE_DOMAINS in all, 1,000-byte subdomains of m.example (accounts.domain has no byte bound), one account each.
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
    const inputOf = async (key: ServedMeasure) =>
      input(w, key, { domain: domains[key] ?? null, includeSubdomains: true, period });
    const credential = (await inputOf("new_users")).credential;
    const handlerAuth = await rowsRead(w.h, dashboardGranted, { credential });
    expect(handlerAuth).toBeGreaterThan(LOCALS);
    expect(handlerAuth).toBeLessThanOrEqual(AUTH);
    const figures: Record<string, number> = {};
    let request = handlerAuth;
    for (const key of SERVED_MEASURES) {
      const statement = key === "active_users" ? LOGINS : WALK;
      const given = await inputOf(key);
      const run = await plannedRun(w.h, statement, adminMeasure, given);
      expect(run.plans, key).toHaveLength(1);
      for (const plan of run.plans) {
        expect(plan.plan.join(" | "), key).not.toContain("BLOOM");
        expect(scansOf(plan.plan, [...SEARCHED, "activity_logins"]), key).toEqual([]);
      }
      const operation = await rowsRead(w.h, adminMeasure, given);
      const out = await rowsOf(w, statement, given);
      if (key === "active_users") {
        expect(run.plans[0]!.query).toBe(ACTIVITY_LOGINS_SQL);
        expect(run.plans[0]!.plan).toEqual(["SEARCH activity_logins USING PRIMARY KEY (day>? AND day<?)"]);
        expect(out.result).toMatchObject({ value: { status: "ok", measure: { data: { length: MEASURE_DAYS } } } });
        expect(out.rows).toHaveLength(MEASURE_ROWS);
        expect(out.rows.length).toBeLessThanOrEqual(R);
        expect(loginBytes(out.rows)).toBeLessThanOrEqual(LOGIN_BYTES_MAX);
      } else {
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
    const body: Record<string, unknown> = { keys: [...SERVED_MEASURES], start_at: start, end_at: end };
    for (const [key, domain] of Object.entries(domains)) {
      body[key] = { domain, include_subdomains: true };
    }
    storeClock(NOW);
    const response = await measureResponse(w, body);
    const text = await response.text();
    expect(response.status, text.slice(0, 200)).toBe(200);
    const answered = JSON.parse(text) as Measure[];
    expect(answered.map((m) => [m.key, m.data.length])).toEqual(SERVED_MEASURES.map((key) => [key, MEASURE_DAYS]));
    expect(answered[0]).toMatchObject({ key: "active_users", total: String(Math.ceil((MEASURE_ROWS - 1) / 174) + 1) });
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(ANSWER_MAXIMUM);
  }, 300_000);

  it("keep the buckets within GROUPS_MAX at the first and last measurable years", async () => {
    const w = await world();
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
      const out = await rowsOf(w, WALK, await input(w, "new_users", { period }));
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

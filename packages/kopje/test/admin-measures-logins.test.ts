import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminMeasure, dayNumber, MEASURE_DAYS, MEASURE_ROWS, measurePeriod } from "../src/domain/admin-measures";
import { handleScheduled } from "../src/jobs/scheduled";
import type { StoreStub } from "../src/platform/store-client";
import { ADMIN_SCOPES, followed, type Measure, measure, measureInput, only } from "./admin-measure-helpers";
import { setSetting, sql, userToken } from "./api-helpers";
import { NOW } from "./app-helpers";
import { BUILD, deferred } from "./helpers";
import { observedSql, plannedRun, type SqlRow } from "./read-helpers";
import { world, type World } from "./remote-suspension-helpers";
import { storeWith } from "./setup-helpers";
import { community } from "./status-helpers";

// The measure active_users (domain/admin-measures.ts activeUsers; Mastodon 4.7.5's active_users_measure.rb): the
// distinct local accounts of the login rows (domain/instance-activity.ts activeLogins) of each window's days as
// written, its series of one point per day, the days kept at the Store's clock (RES-4) across midnight and the
// cron's prune, the cap on the rows read, and the two caps on the dates.

const D = "d.example";
const LOGINS = /FROM activity_logins/;
const DAY_NS = 86_400_000_000_000n;
const FORBIDDEN = { status: 403, body: { error: "Forbidden" } };
const TOO_LONG = { status: 422, body: { error: `date range too long (at most ${MEASURE_DAYS} days)` } };
// world()'s local accounts: the owner, alice, bob, carol and dan.
const LOCALS = 5;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The Store's clock at `iso` from here on, Date only so that vi.waitFor's timers still run; the Worker's stays NOW.
function storeClock(iso: string): number {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(iso));
  return Date.parse(iso);
}

const account = (n: number) => String(100_000_000_000_000_000n + BigInt(n));

async function logins(store: StoreStub, rows: [day: string, n: number][]): Promise<void> {
  for (const [day, n] of rows) {
    await sql(store, "INSERT INTO activity_logins (day, account_id) VALUES (?, ?)", day, account(n));
  }
}

// The logins an authenticated request records (noteActivity, on the Worker's day NOW) written first for every local
// account, so the answers do not depend on when those writes land: they write nothing more.
async function settled(w: World): Promise<void> {
  await sql(
    w.h.store,
    "INSERT OR IGNORE INTO activity_logins (day, account_id) SELECT ?, account_id FROM local_accounts",
    new Date(NOW).toISOString().slice(0, 10),
  );
}

const users = (start_at: string, end_at: string, extra: Record<string, unknown> = {}) => ({
  keys: ["active_users"],
  start_at,
  end_at,
  ...extra,
});

const point = (day: string, value: string) => ({ date: `${day}T00:00:00Z`, value });

// The UTC dates as written and as instants.
const at = (date: string) => ({ date: dayNumber(date), ns: BigInt(dayNumber(date)) * DAY_NS });

// The login statements active_users runs directly at the Store's time `storeNow`, the rows they return, the rows they
// read (a range that ends before its LIMIT also reads the entry past it, when there is one), and the result.
async function loginRead(w: World, start: string, end: string, storeNow: number) {
  const period = measurePeriod(at(start), at(end), { axis: false });
  if (period === "too_long") {
    throw new Error("too long");
  }
  const input = await measureInput(
    w,
    { key: "active_users", domain: null, includeSubdomains: false, period },
    storeNow,
  );
  const planned = await plannedRun(w.h, LOGINS, adminMeasure, input);
  const rows = await runInDurableObject(w.h.store, (_instance, state) => {
    const seen: SqlRow[] = [];
    adminMeasure.run(
      observedSql(state.storage.sql, (returned, query) => {
        if (LOGINS.test(query)) {
          seen.push(...returned);
        }
      }),
      input,
    );
    return seen;
  });
  const read = planned.plans.reduce((sum, plan) => sum + plan.rows, 0);
  return { result: planned.result, statements: planned.plans.length, rows: rows.length, read };
}

describe("the measure active_users", () => {
  it("count each window's distinct accounts over its whole UTC days as written, and each day's", async () => {
    const w = await world();
    await settled(w);
    storeClock("2026-10-12T05:00:00.000Z");
    // Accounts 1 (A) to 10: the ends of both windows of 2026-10-01 to 2026-10-07, A on two days, and a day outside
    // each window.
    await logins(w.h.store, [
      ["2026-09-23", 9],
      ["2026-09-24", 1],
      ["2026-09-30", 2],
      ["2026-09-30", 3],
      ["2026-10-01", 1],
      ["2026-10-01", 4],
      ["2026-10-01", 5],
      ["2026-10-07", 4],
      ["2026-10-07", 6],
      ["2026-10-07", 7],
      ["2026-10-07", 8],
      ["2026-10-08", 10],
    ]);
    const week = [
      point("2026-10-01", "3"),
      ...["02", "03", "04", "05", "06"].map((day) => point(`2026-10-${day}`, "0")),
      point("2026-10-07", "4"),
    ];
    const m = await only(w, users("2026-10-01", "2026-10-07"));
    expect(m).toEqual({ key: "active_users", unit: null, total: "6", previous_total: "3", data: week });
    expect(Object.keys(m)).toEqual(["key", "unit", "total", "previous_total", "data"]);
    // The dates as written, not the instants' days (2026-09-30T15:00Z to 2026-10-07T14:59Z).
    expect(await only(w, users("2026-10-01T00:00:00+09:00", "2026-10-07T23:59:00+09:00"))).toEqual(m);
    // 366 written days (368 axis steps), and a year of 365: each kept login counts once, the Worker's day included.
    const all = String(10 + LOCALS);
    const long = await only(w, users("2025-12-31T00:00:00+14:00", "2026-12-31T23:59:00-12:00"));
    expect(long).toMatchObject({ total: all, previous_total: "0" });
    expect(long.data).toHaveLength(366);
    expect([long.data[0], long.data.at(-1)]).toEqual([point("2025-12-31", "0"), point("2026-12-31", "0")]);
    const year = await only(w, users("2026-01-01", "2026-12-31"));
    expect(year).toMatchObject({ total: all, previous_total: "0" });
    expect(year.data).toHaveLength(365);
    expect(year.data.filter((p) => p.value !== "0")).toEqual([
      point("2026-09-23", "1"),
      point("2026-09-24", "1"),
      point("2026-09-30", "2"),
      point("2026-10-01", "3"),
      point("2026-10-07", "4"),
      point("2026-10-08", "1"),
      point("2026-10-12", String(LOCALS)),
    ]);
  });

  it("count the kept days' rows only, at the Store's clock, both ends included", async () => {
    const w = await world();
    await settled(w);
    // Kept at 2026-11-29T05:00Z: 2026-05-29 to 2026-11-30.
    storeClock("2026-11-29T05:00:00.000Z");
    await logins(w.h.store, [
      ["2026-05-28", 1],
      ["2026-05-29", 2],
      ["2026-11-30", 3],
      ["2026-12-01", 4],
    ]);
    const m = await only(w, users("2026-05-28", "2026-12-01"));
    expect(m.total).toBe(String(2 + LOCALS));
    const value = (day: string) => m.data.find((p) => p.date === `${day}T00:00:00Z`)?.value;
    expect(["2026-05-28", "2026-05-29", "2026-11-30", "2026-12-01"].map(value)).toEqual(["0", "1", "1", "0"]);
    expect(
      await sql(w.h.store, "SELECT count(*) AS n FROM activity_logins WHERE day IN ('2026-05-28', '2026-12-01')"),
    ).toEqual([{ n: 2 }]);
  });

  it("judge the kept days at the Store's clock across midnight, as the cron's prune does", async () => {
    const held = deferred();
    const calls: unknown[] = [];
    const wrapStore = (store: StoreStub): StoreStub =>
      storeWith(store, {
        adminMeasure: async (build, input) => {
          calls.push(input);
          if (calls.length === 1) {
            await held.promise;
          }
          return (store as unknown as Record<string, (b: unknown, i: unknown) => Promise<unknown>>).adminMeasure!(
            build,
            input,
          );
        },
      });
    const h = await community(["owner"], "read write follow", { wrapStore });
    await setSetting(h.store, "admin_email", "owner@example.com");
    const w = { h, admin: await userToken(h, "owner@example.com", ADMIN_SCOPES) } as unknown as World;
    const before = "2026-11-29T23:59:59.999Z";
    h.now.mockReturnValue(Date.parse(before));
    storeClock(before);
    // Kept at the 29th (2026-05-29 to 2026-11-30), not at the 30th (from 2026-05-30).
    await logins(h.store, [["2026-05-29", 1]]);
    const day = users("2026-05-29", "2026-05-29");
    const request = measure(w, day);
    let answer: Awaited<typeof request>;
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // The handler took its credential on the 29th; the Store's clock passes midnight before the call reaches it.
      vi.setSystemTime(Date.parse("2026-11-30T00:00:00.001Z"));
    } finally {
      held.resolve();
      answer = await request;
    }
    // Released after midnight, before any prune: the row is stored and not counted.
    expect(await sql(h.store, "SELECT count(*) AS n FROM activity_logins WHERE day = '2026-05-29'")).toEqual([
      { n: 1 },
    ]);
    expect((answer.body as Measure[])[0]).toMatchObject({ total: "0", data: [point("2026-05-29", "0")] });
    // The cron, its Worker clock still on the 29th: the Store's clock decides, and the row is deleted.
    await handleScheduled({ ...h.env, MAINTENANCE: "off" } as unknown as Env, {
      build: () => BUILD,
      now: () => Date.parse(before),
      store: () => h.store,
    });
    expect(await sql(h.store, "SELECT count(*) AS n FROM activity_logins WHERE day = '2026-05-29'")).toEqual([
      { n: 0 },
    ]);
    expect((await only(w, day)).total).toBe("0");
  });

  it("count a day kept at the Store's clock before and after a prune at that clock", async () => {
    const w = await world();
    storeClock("2026-11-29T23:59:59.999Z");
    await logins(w.h.store, [["2026-05-29", 1]]);
    expect((await only(w, users("2026-05-29", "2026-05-29"))).total).toBe("1");
    expect(await w.h.store.pruneActivity(BUILD)).toMatchObject({ logins: 0 });
    expect((await only(w, users("2026-05-29", "2026-05-29"))).total).toBe("1");
  });

  it(`answer 422 above ${MEASURE_ROWS} candidate login rows, reading at most one past them`, async () => {
    const w = await world();
    await settled(w);
    // Kept at 2026-12-11T05:00Z: from 2026-06-10. The windows of 2026-08-01 to 2026-09-30: 2026-05-31 to 2026-07-31
    // and the request's, so the read is 2026-06-10 to 2026-09-30, 113 days. MEASURE_ROWS rows of 177 accounts: 176 on
    // every day, the last on each but 2026-09-30, so 177 in each window.
    const storeNow = storeClock("2026-12-11T05:00:00.000Z");
    await sql(
      w.h.store,
      `WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < ?1 - 1)
			INSERT INTO activity_logins (day, account_id)
			SELECT date('2026-06-10', '+' || (k % 113) || ' days'), printf('%018d', 200000000000000000 + k / 113) FROM n`,
      MEASURE_ROWS,
    );
    const read = () => loginRead(w, "2026-08-01", "2026-09-30", storeNow);
    const atCap = await read();
    expect(atCap.statements).toBe(1);
    expect(atCap.rows).toBe(MEASURE_ROWS);
    // The candidates and the entry that ends the range (the local accounts' logins of 2026-10-12).
    expect(atCap.read).toBe(MEASURE_ROWS + 1);
    expect(atCap.result).toMatchObject({ value: { status: "ok" } });
    const totals = async () => {
      const m = await only(w, users("2026-08-01", "2026-09-30"));
      return [m.total, m.previous_total];
    };
    const kept = await totals();
    expect(kept).toEqual(["177", "177"]);
    // Rows in the requested days but before the kept ones are not read: the same answer and rows.
    await sql(
      w.h.store,
      `WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < 999)
			INSERT INTO activity_logins (day, account_id)
			SELECT date('2026-05-31', '+' || (k % 10) || ' days'), printf('%018d', 300000000000000000 + k) FROM n`,
    );
    expect(await read()).toMatchObject({ rows: MEASURE_ROWS, read: MEASURE_ROWS + 1 });
    expect(await totals()).toEqual(kept);
    // Ten more candidates, and the total is not known: the read stops at one past the cap, whatever lies beyond it.
    await logins(
      w.h.store,
      Array.from({ length: 10 }, (_, i) => ["2026-09-30", 999_990 + i] as [string, number]),
    );
    const beyond = await read();
    expect(beyond.result).toEqual({ status: "ok", value: { status: "too_many", rows: "logins" } });
    expect(beyond).toMatchObject({ rows: MEASURE_ROWS + 1, read: MEASURE_ROWS + 1 });
    expect(await measure(w, users("2026-08-01", "2026-09-30"))).toEqual({
      status: 422,
      body: { error: `too many logins to count (more than ${MEASURE_ROWS}); the total is not known` },
    });
  }, 120_000);

  it("read nothing for reversed written dates, or a window wholly outside the kept days", async () => {
    const w = await world();
    const storeNow = storeClock("2026-10-12T05:00:00.000Z");
    await logins(w.h.store, [
      ["2025-01-01", 1],
      ["2025-01-02", 2],
      ["2026-10-03", 3],
    ]);
    expect(await loginRead(w, "2026-10-05", "2026-10-01", storeNow)).toMatchObject({ statements: 0, rows: 0 });
    expect(await only(w, users("2026-10-05", "2026-10-01"))).toEqual({
      key: "active_users",
      unit: null,
      total: "0",
      previous_total: "0",
      data: [],
    });
    expect(await loginRead(w, "2025-01-01", "2025-01-03", storeNow)).toMatchObject({ statements: 0, rows: 0 });
    expect(await only(w, users("2025-01-01", "2025-01-03"))).toMatchObject({
      total: "0",
      previous_total: "0",
      data: [point("2025-01-01", "0"), point("2025-01-02", "0"), point("2025-01-03", "0")],
    });
    // The kept part of a window is read.
    expect(await loginRead(w, "2026-10-03", "2026-10-03", storeNow)).toMatchObject({ statements: 1, rows: 1 });
  });

  it("cap its written window, and the instant axis only for the keys that use it", async () => {
    const w = await world();
    await settled(w);
    storeClock("2026-10-12T05:00:00.000Z");
    await logins(w.h.store, [
      ["2026-09-29", 1],
      ["2026-10-01", 2],
      ["2026-10-02", 2],
      ["2026-10-02", 3],
    ]);
    // The instants reversed (2026-10-02T11:59Z, 2026-10-01T10:00Z), the written dates ascending: no axis, two days.
    expect(await only(w, users("2026-10-01T23:59:00-12:00", "2026-10-02T00:00:00+14:00"))).toMatchObject({
      total: "2",
      previous_total: "1",
      data: [point("2026-10-01", "1"), point("2026-10-02", "2")],
    });
    // The instants ascending, the written dates reversed: an empty window.
    expect(await only(w, users("2026-10-02T00:00:00+14:00", "2026-10-01T23:59:00-12:00"))).toMatchObject({
      total: "0",
      previous_total: "0",
      data: [],
    });
    // 366 written days and 368 axis steps: served alone, refused with a key that uses the axis.
    const long = users("2025-12-31T00:00:00+14:00", "2026-12-31T23:59:00-12:00");
    expect((await only(w, long)).data).toHaveLength(MEASURE_DAYS);
    expect(await measure(w, { ...long, keys: ["active_users", "new_users"] })).toEqual(TOO_LONG);
    expect(await measure(w, { ...long, keys: ["new_users"] })).toEqual(TOO_LONG);
    // 367 written days and 364 axis steps: refused with active_users, alone or not; new_users alone is served.
    const written = users("2026-01-01T23:59:00-12:00", "2027-01-02T00:00:00+14:00");
    expect(await measure(w, written)).toEqual(TOO_LONG);
    expect(await measure(w, { ...written, keys: ["new_users", "active_users"] })).toEqual(TOO_LONG);
    expect((await only(w, { ...written, keys: ["new_users"] })).data).toHaveLength(364);
  });

  it("need both dates, and answer with other keys in order", async () => {
    const w = await world();
    await settled(w);
    storeClock(new Date(NOW).toISOString());
    await followed(w, w.alice.id, 2, D);
    const undated = { status: 422, body: { error: "measure active_users needs start_at and end_at" } };
    for (const dates of [{}, { start_at: "2026-10-01" }, { end_at: "2026-10-01" }]) {
      expect(await measure(w, { keys: ["active_users"], ...dates })).toEqual(undated);
      expect(
        await measure(w, { keys: ["instance_follows", "active_users"], instance_follows: { domain: D }, ...dates }),
      ).toEqual(undated);
    }
    const answer = await measure(w, {
      keys: ["instance_follows", "active_users", "instance_follows"],
      instance_follows: { domain: D },
      start_at: "2026-10-12",
      end_at: "2026-10-12",
    });
    expect(answer).toEqual({
      status: 200,
      body: [
        { key: "instance_follows", unit: null, total: "2", data: [{ date: "2026-10-12", value: "0" }] },
        {
          key: "active_users",
          unit: null,
          total: String(LOCALS),
          previous_total: "0",
          data: [point("2026-10-12", String(LOCALS))],
        },
        { key: "instance_follows", unit: null, total: "2", data: [{ date: "2026-10-12", value: "0" }] },
      ],
    });
  });

  it("refuse anyone but the OAuth admin first, and answer while the instance activity is off", async () => {
    const w = await world();
    await settled(w);
    storeClock(new Date(NOW).toISOString());
    const body = { keys: ["active_users"] };
    // The OAuth admin would be answered 422; everyone else is refused before the body is read.
    expect((await measure(w, body)).status).toBe(422);
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    for (const token of [alice, null, "not-a-token"]) {
      expect(await measure(w, body, token)).toEqual(FORBIDDEN);
    }
    expect(await measure(w, body, await userToken(w.h, "owner@example.com", "read"))).toEqual({
      status: 403,
      body: { error: "This action is outside the authorized scopes" },
    });
    // The setting gates the public answer only (Mastodon's measure does not read it).
    await setSetting(w.h.store, "activity_api_enabled", "false");
    expect((await only(w, users("2026-10-12", "2026-10-12"))).total).toBe(String(LOCALS));
    // A suspended owner's token is refused as suspended.
    const [owner] = await sql<{ id: string }>(
      w.h.store,
      "SELECT account_id AS id FROM local_accounts WHERE email = 'owner@example.com'",
    );
    expect(await w.h.store.suspendAccount(BUILD, { accountId: owner!.id, now: NOW })).toEqual({ suspended: true });
    expect(await measure(w, body)).toEqual({ status: 403, body: { error: "Your login is currently disabled" } });
  });
});

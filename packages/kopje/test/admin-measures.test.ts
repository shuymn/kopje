import { describe, expect, it } from "vitest";

import { adminMeasure, MEASURE_DAYS, MEASURE_ROWS } from "../src/domain/admin-measures";
import { SEVER_ROUND } from "../src/domain/remote-suspension";
import { MAX_MEASURE_KEYS } from "../src/mastodon/admin";
import {
  ADMIN_SCOPES,
  cachedFile,
  followed,
  followersOn,
  type Measure,
  measure,
  measureInput,
  MEASURES,
  MEDIA_CHARGE_MAX,
  remoteAccountsOn,
} from "./admin-measure-helpers";
import { bearer, form, json, sql, userToken } from "./api-helpers";
import { appTokenWith, rowsRead } from "./read-helpers";
import { round, world, type World } from "./remote-suspension-helpers";

// The admin metrics (Api::V1::Admin::{Measures,Dimensions,Retention}Controller of Mastodon 4.5.11): the measure
// instance_follows (domain/admin-measures.ts; InstanceFollowsMeasure), its total, series, caps and answer shape
// (REST::Admin::MeasureSerializer), the request's order of refusals (Mastodon 4.7.5's), and dimensions and retention
// answering `[]`.
// The other measures: test/admin-measures-keys.test.ts; walks, plans and budgets: test/admin-measures-bounds.test.ts.

const D = "d.example";
const FORBIDDEN = { status: 403, body: { error: "Forbidden" } };
const OUTSIDE = { status: 403, body: { error: "This action is outside the authorized scopes" } };
const missing = (key: string) => ({
  status: 400,
  body: { error: `param is missing or the value is empty or invalid: ${key}` },
});
const INVALID_DATE = { status: 422, body: { error: "Invalid date supplied" } };

// Fediblockhole's request (fetch_instance_follows, fediblockhole/__init__.py:546-549), with optional extras.
const follows = (domain: string, extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  keys: ["instance_follows"],
  instance_follows: { domain, ...extra },
  ...top,
});

async function total(w: World, domain: string, extra: Record<string, unknown> = {}): Promise<string> {
  const answer = await measure(w, follows(domain, extra));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return (answer.body as Measure[])[0]!.total;
}

// The largest answer, from each field's own maximum: MAX_MEASURE_KEYS measures, each with the longest key and unit, a
// total and every point's value at MEASURE_ROWS slots of MEDIA_CHARGE_MAX bytes (a walk counts no more candidates, and
// no slot more bytes; a count is at most MEASURE_ROWS), the longest human_value ("1023 Bytes"), previous_total at
// MEASURE_ROWS, and MEASURE_DAYS points dated YYYY-MM-DD (a four-digit year: dates outside 1583 to 9998 are refused),
// as JSON bytes: all ASCII, nothing escapes. No one measure has all of them.
const LARGEST_SUM = String(MEASURE_ROWS * MEDIA_CHARGE_MAX);
const ANSWER_MAXIMUM = JSON.stringify(
  Array.from({ length: MAX_MEASURE_KEYS }, () => ({
    key: "instance_media_attachments",
    unit: "bytes",
    total: LARGEST_SUM,
    human_value: "1023 Bytes",
    previous_total: String(MEASURE_ROWS),
    data: Array.from({ length: MEASURE_DAYS }, () => ({ date: "9998-12-31", value: LARGEST_SUM })),
  })),
).length;

describe("the measure instance_follows", () => {
  it("count local accounts' accepted follows of the domain's accounts, as Mastodon's entity", async () => {
    const w = await world();
    await followed(w, w.alice.id, 3, D);
    await followed(w, w.bob.id, 2, "sub.d.example");
    await followed(w, w.carol.id, 4, "pending.example", "pending");
    await followed(w, w.carol.id, 5, "other.example");
    // Follows of local accounts: by remote accounts on the domain, and between local accounts.
    await sql(
      w.h.store,
      `INSERT INTO follows (account_id, target_account_id, state)
			SELECT id, ?, 'accepted' FROM accounts WHERE domain = ?`,
      w.dan.id,
      D,
    );
    await sql(
      w.h.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      w.alice.id,
      w.bob.id,
    );
    const answer = await measure(w, follows(D));
    // measure_serializer.rb:3-8: no human_value and no previous_total for this measure.
    expect(answer).toEqual({
      status: 200,
      body: [{ key: "instance_follows", unit: null, total: "3", data: [] }],
    });
    expect(Object.keys((answer.body as Measure[])[0]!)).toEqual(["key", "unit", "total", "data"]);
    // include_subdomains in the total (instance_follows_measure.rb:20-24).
    expect(await total(w, D, { include_subdomains: true })).toBe("5");
    expect(await total(w, D, { include_subdomains: false })).toBe("3");
    expect(await total(w, "sub.d.example")).toBe("2");
    expect(await total(w, "other.example")).toBe("5");
    expect(await total(w, "d.example.")).toBe("3");
    expect(await total(w, "D.Example")).toBe("3");
    // A pending request is not a follow (row 20).
    expect(await total(w, "pending.example")).toBe("0");
    expect(await total(w, "pending.example", { include_subdomains: true })).toBe("0");
    expect(await total(w, "example")).toBe("0");
    expect(await total(w, "nothing.example")).toBe("0");
    expect(await total(w, "")).toBe("0");
  });

  it("count a follow that exists only on a subdomain 0 by default and 1 with include_subdomains", async () => {
    const w = await world();
    await followed(w, w.alice.id, 1, "a.b.example");
    await followed(w, w.alice.id, 1, "xb.example");
    expect(await total(w, "b.example")).toBe("0");
    expect(await total(w, "b.example", { include_subdomains: "1" })).toBe("1");
    const answer = await w.h.request(
      MEASURES,
      bearer(
        w.admin,
        form({
          "keys[]": "instance_follows",
          "instance_follows[domain]": "b.example",
          "instance_follows[include_subdomains]": "true",
        }),
      ),
    );
    expect((await answer.json<Measure[]>())[0]!.total).toBe("1");
  });

  it("give per-day counts by follows.created_at from start_at to end_at, both included, of the domain itself", async () => {
    const w = await world();
    await followed(w, w.alice.id, 6, D);
    await followed(w, w.bob.id, 2, "sub.d.example");
    const ids = (await sql<{ id: number }>(w.h.store, "SELECT id FROM follows ORDER BY id")).map((row) => row.id);
    const dates = [
      "2026-09-30",
      "2026-10-01",
      "2026-10-01",
      "2026-10-03",
      "2026-10-03",
      "2026-10-04",
      "2026-10-01",
      "2026-10-02",
    ];
    for (const [i, id] of ids.entries()) {
      await sql(w.h.store, "UPDATE follows SET created_at = ? WHERE id = ?", `${dates[i]}T23:59:59.999Z`, id);
    }
    const range = { start_at: "2026-10-01", end_at: "2026-10-03" };
    // A point's date as Rails serializes the axis' SQL date (query_helper.rb:6-8).
    const point = (date: string, value: string) => ({ date, value });
    expect((await measure(w, follows(D, {}, range))).body).toEqual([
      {
        key: "instance_follows",
        unit: null,
        total: "6",
        data: [point("2026-10-01", "2"), point("2026-10-02", "0"), point("2026-10-03", "2")],
      },
    ]);
    // With include_subdomains the total counts the subdomain's follows, the series the domain's only, as 4.5.11's
    // account_domain_sql compares with a LIKE that has no wildcard (query_helper.rb:26-32).
    const subdomains = (await measure(w, follows(D, { include_subdomains: true }, range))).body as Measure[];
    expect(subdomains[0]!.total).toBe("8");
    expect(subdomains[0]!.data).toEqual([point("2026-10-01", "2"), point("2026-10-02", "0"), point("2026-10-03", "2")]);
    // The axis steps a day at a time from the instant start_at names, then casts each step to its UTC date
    // (generate_series(start_at::timestamp, end_at::timestamp, '1 day')::date): from noon on 1 October to midnight
    // on 3 October gives two steps, 1 and 2 October; an offset is read into UTC first.
    const data = async (top: Record<string, string>) =>
      ((await measure(w, follows(D, {}, top))).body as Measure[])[0]!.data;
    expect(await data({ start_at: "2026-10-01T12:00:00Z", end_at: "2026-10-03" })).toEqual([
      point("2026-10-01", "2"),
      point("2026-10-02", "0"),
    ]);
    expect(await data({ start_at: "2026-10-01T12:00:00Z", end_at: "2026-10-03T12:00:00Z" })).toHaveLength(3);
    expect(await data({ start_at: "2026-10-01T23:00:00-02:00", end_at: "2026-10-03T00:30+00:00" })).toEqual([
      point("2026-10-02", "0"),
    ]);
    expect(await data({ start_at: "2026-10-01T12:00:00", end_at: "2026-10-02T11:59:59.999" })).toEqual([
      point("2026-10-01", "2"),
    ]);
    // No series without both dates, or when end_at is before start_at (generate_series gives none).
    for (const top of [
      { start_at: "2026-10-01" },
      { end_at: "2026-10-01" },
      { start_at: "2026-10-02", end_at: "2026-10-01" },
    ]) {
      expect((await measure(w, follows(D, {}, top))).body).toEqual([
        { key: "instance_follows", unit: null, total: "6", data: [] },
      ]);
    }
  });

  it(`cap the series at ${MEASURE_DAYS} days with 422`, async () => {
    const w = await world();
    await followed(w, w.alice.id, 1, D);
    // A range Mastodon 4.5.21's range clamp would cut to its last two years (base_measure.rb:20-25) is past the cap
    // too: Kopje answers no range the clamp moves. Anyone but the OAuth admin is refused first.
    const sixYears = follows(D, {}, { start_at: "2020-01-01", end_at: "2026-01-01" });
    expect(await measure(w, sixYears)).toEqual({
      status: 422,
      body: { error: `date range too long (at most ${MEASURE_DAYS} days)` },
    });
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    for (const token of [alice, null]) {
      expect(await measure(w, sixYears, token)).toEqual(FORBIDDEN);
    }
    const full = await measure(w, follows(D, {}, { start_at: "2025-01-01", end_at: "2026-01-01" }));
    expect(full.status).toBe(200);
    expect((full.body as Measure[])[0]!.data).toHaveLength(MEASURE_DAYS);
    expect(await measure(w, follows(D, {}, { start_at: "2025-01-01", end_at: "2026-01-02" }))).toEqual({
      status: 422,
      body: { error: `date range too long (at most ${MEASURE_DAYS} days)` },
    });
    // The cap counts the generated steps: a range that starts in the afternoon steps once less.
    const late = await measure(w, follows(D, {}, { start_at: "2025-01-01T12:00:00Z", end_at: "2026-01-02" }));
    expect((late.body as Measure[])[0]!.data).toHaveLength(MEASURE_DAYS);
  });

  it(`answer 422 above ${MEASURE_ROWS} walked follows, never an undercount, with reads bounded by the walk`, async () => {
    const w = await world();
    await followed(w, w.alice.id, MEASURE_ROWS - 3, "big.example");
    await followed(w, w.bob.id, 1, D);
    // A pending request is walked (it is a stored edge) but not counted.
    await followed(w, w.carol.id, 2, "pending.example", "pending");
    expect(await total(w, D)).toBe("1");
    expect(await total(w, "big.example")).toBe(String(MEASURE_ROWS - 3));
    const input = await measureInput(w, { key: "instance_follows", domain: D, includeSubdomains: false, period: null });
    const atCap = await rowsRead(w.h, adminMeasure, input);
    // Accounts nobody follows and remote accounts' follows of local accounts are not walked: the walk starts at the
    // local accounts (CROSS JOIN), so none of their rows is read.
    await followersOn(w, w.carol.id, 30_000, "fans.example");
    expect(await rowsRead(w.h, adminMeasure, input)).toBe(atCap);
    // One edge more, pending or not, wherever it points, and the total is not known.
    await followed(w, w.dan.id, 1, "elsewhere.example", "pending");
    expect(await measure(w, follows(D))).toEqual({
      status: 422,
      body: { error: `too many follows to count (more than ${MEASURE_ROWS}); the total is not known` },
    });
    await followed(w, w.dan.id, 10_000, "more.example");
    expect((await measure(w, follows("more.example"))).status).toBe(422);
    // The walk stops at its cap: the reads past it do not grow with the follows.
    const beyond = await rowsRead(w.h, adminMeasure, input);
    expect(beyond).toBeLessThan(atCap + 50);
    // Per walked follow: its index entry, its row (state, created_at) and its target's row (domain).
    expect(atCap).toBeLessThan(4 * (MEASURE_ROWS + 1) + 100);
  }, 60_000);

  it("refuse other callers, then read the OAuth admin's body in Mastodon 4.7.5's order", async () => {
    const w = await world();
    await followed(w, w.alice.id, 2, D);
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    const app = await appTokenWith(w.h, "admin:read");
    // params.require(:keys) (measures_controller.rb:21): absent, blank, [] or {} answers 400 before anything else.
    for (const body of [{}, { keys: [] }, { keys: "" }, { keys: " \u0085" }, { keys: null }, { keys: {} }]) {
      expect(await measure(w, { ...body, start_at: "yesterday" }), JSON.stringify(body)).toEqual(missing("keys"));
    }
    const formKeys = async (fields: Record<string, string>) => {
      const response = await w.h.request(MEASURES, bearer(w.admin, form(fields)));
      return { status: response.status, body: await response.json<unknown>() };
    };
    expect(await formKeys({ keys: "", start_at: "yesterday" })).toEqual(missing("keys"));
    // A form's keys[]= is [""], which Rails does not find blank: no known key, so `[]`.
    expect(await formKeys({ "keys[]": "", start_at: "yesterday" })).toEqual({ status: 200, body: [] });
    // In retrieve's order (measure.rb:21-26): the first known key's object, then the dates, then later keys' objects.
    expect(await measure(w, { keys: ["instance_follows"] })).toEqual(missing("instance_follows"));
    expect(await measure(w, { keys: ["instance_follows"], instance_follows: {} })).toMatchObject({ status: 400 });
    for (const key of ["instance_accounts", "instance_statuses", "tag_uses", "tag_accounts", "tag_servers"]) {
      expect(await measure(w, { keys: [key] })).toEqual(missing(key));
    }
    for (const date of ["2026-02-30", "yesterday", "2026-10-01garbage", "2026-10-01T25:00", "2026-10-01T10:00+24:00"]) {
      expect(await measure(w, follows(D, {}, { start_at: date, end_at: "2026-10-01" }))).toEqual(INVALID_DATE);
    }
    const bad = { start_at: "yesterday", end_at: "2026-10-01" };
    expect(await measure(w, { keys: ["new_users", "instance_accounts"], ...bad })).toEqual(INVALID_DATE);
    expect(await measure(w, { keys: ["nothing", "instance_accounts", "new_users"], ...bad })).toEqual(
      missing("instance_accounts"),
    );
    expect(await measure(w, { keys: ["new_users", "instance_accounts"] })).toEqual(missing("instance_accounts"));
    // The admin gate first (permissions_concern.rb, before authorize_if_got_token!): anyone but the OAuth admin is
    // refused, an unknown token, an app token and another account's token with or without admin:read included,
    // whatever the body; then the OAuth admin's token without admin:read answers 403 outside its scopes.
    const narrow = await userToken(w.h, "alice@example.com", "read");
    const adminNarrow = await userToken(w.h, "owner@example.com", "read");
    const bodies = [
      {},
      { keys: ["instance_follows"] },
      follows(D, {}, { start_at: "yesterday" }),
      { keys: ["new_users", "instance_accounts"], ...bad },
      { keys: ["active_users"] },
      { keys: ["new_users"] },
      follows(D),
    ];
    for (const body of bodies) {
      for (const token of ["not-a-token", narrow, alice, app, null]) {
        expect(await measure(w, body, token), JSON.stringify(body)).toEqual(FORBIDDEN);
      }
      expect(await measure(w, body, adminNarrow)).toEqual(OUTSIDE);
    }
    // Measure.retrieve's filter_map: unknown keys are left out, each known key answers once per mention, in order.
    expect(await measure(w, { keys: ["nothing", "constructor", "__proto__"] })).toEqual({ status: 200, body: [] });
    expect(await measure(w, { keys: "instance_follows", instance_follows: { domain: D } })).toEqual({
      status: 200,
      body: [{ key: "instance_follows", unit: null, total: "2", data: [] }],
    });
    const answer = await measure(w, { ...follows(D), keys: ["nothing", "instance_follows", "instance_follows"] });
    expect(answer.body).toEqual([
      { key: "instance_follows", unit: null, total: "2", data: [] },
      { key: "instance_follows", unit: null, total: "2", data: [] },
    ]);
  });

  it(`bound the answer: at most ${MAX_MEASURE_KEYS} known keys, each computed once`, async () => {
    const w = await world();
    await followed(w, w.alice.id, 2, D);
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    // Each repeat carries the whole series, so the keys are bounded: MAX_MEASURE_KEYS keys of a full year stay
    // within a known size, one more answers 422 (and 403 to anyone else).
    const year = { start_at: "2025-01-01", end_at: "2026-01-01" };
    const many = (n: number) => ({ ...follows(D, {}, year), keys: Array<string>(n).fill("instance_follows") });
    const full = await w.h.request(MEASURES, bearer(w.admin, json(many(MAX_MEASURE_KEYS))));
    expect(full.status).toBe(200);
    const bytes = (await full.arrayBuffer()).byteLength;
    expect(bytes).toBeGreaterThan(MAX_MEASURE_KEYS * MEASURE_DAYS * 30);
    expect(bytes).toBeLessThanOrEqual(ANSWER_MAXIMUM);
    expect(ANSWER_MAXIMUM).toBeLessThan(400 * 1024);
    expect(await measure(w, many(MAX_MEASURE_KEYS + 1))).toEqual({
      status: 422,
      body: { error: `too many measure keys (at most ${MAX_MEASURE_KEYS})` },
    });
    expect((await measure(w, many(MAX_MEASURE_KEYS + 1), alice)).status).toBe(403);
    // Only known keys count: one served key among many unknown is answered.
    const mixed = await measure(w, { ...follows(D), keys: ["instance_follows", ...Array<string>(20).fill("nothing")] });
    expect(mixed).toEqual({ status: 200, body: [{ key: "instance_follows", unit: null, total: "2", data: [] }] });
  });

  it("bound the answer of the largest media sums the fixtures make", async () => {
    const w = await world();
    const account = String((await remoteAccountsOn(w, 1, D)) + 1).padStart(18, "0");
    // One video at its reservation with a recorded still (MEDIA_CHARGE_MAX bytes) on each day of a year.
    for (let day = 0; day < MEASURE_DAYS; day += 1) {
      await cachedFile(w, account, {
        category: "video",
        charge: MEDIA_CHARGE_MAX,
        createdAt: new Date(Date.UTC(2025, 0, 1) + day * 86_400_000).toISOString(),
        still: { state: "stored", charge: 2 * 1024 * 1024 },
      });
    }
    const body = {
      keys: Array<string>(MAX_MEASURE_KEYS).fill("instance_media_attachments"),
      instance_media_attachments: { domain: D },
      start_at: "2025-01-01",
      end_at: "2026-01-01",
    };
    const answer = await w.h.request(MEASURES, bearer(w.admin, json(body)));
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const measures = JSON.parse(text) as Measure[];
    expect(measures[0]!.total).toBe(String(MEASURE_DAYS * MEDIA_CHARGE_MAX));
    expect(measures[0]!.data.at(-2)).toEqual({ date: "2025-12-31", value: String(MEDIA_CHARGE_MAX) });
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(ANSWER_MAXIMUM);
  }, 60_000);

  it("falls as the domain job severs a blocked domain (row 20); a domain with only pending follows totals 0", async () => {
    const w = await world();
    // More follows than a severing round reads (SEVER_ROUND), so the total falls over several rounds.
    await followed(w, w.alice.id, SEVER_ROUND, D);
    await followed(w, w.bob.id, SEVER_ROUND + 50, D);
    await followed(w, w.carol.id, 3, "pending.example", "pending");
    const all = 2 * SEVER_ROUND + 50;
    expect(await total(w, D)).toBe(String(all));
    expect(await total(w, "pending.example")).toBe("0");
    const block = await w.h.request(
      "/api/v1/admin/domain_blocks",
      bearer(w.admin, json({ domain: D, severity: "suspend" })),
    );
    expect(block.status).toBe(200);
    // The block commits at once; the follows end in the job's rounds, each in its own transaction.
    expect(await total(w, D)).toBe(String(all));
    const seen = [all];
    while ((await round(w.h.store)) !== null) {
      seen.push(Number(await total(w, D)));
    }
    expect(seen.at(-1)).toBe(0);
    expect(seen).toEqual([...seen].toSorted((a, b) => b - a));
    expect(new Set(seen).size).toBeGreaterThan(2);
  });
});

describe("the metrics' refusal order", () => {
  it("refuse every caller but the OAuth admin before reading the body, a malformed one included", async () => {
    const w = await world();
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    const app = await appTokenWith(w.h, "admin:read");
    const narrow = await userToken(w.h, "alice@example.com", "read");
    const adminNarrow = await userToken(w.h, "owner@example.com", "read");
    const malformed = async (path: string, token: string | null) => {
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{" };
      const response = await w.h.request(path, token === null ? init : bearer(token, init));
      return { status: response.status, body: await response.json<unknown>() };
    };
    for (const path of [MEASURES, "/api/v1/admin/retention"]) {
      // The body is parsed for the OAuth admin alone, so only the admin learns it is malformed.
      expect(await malformed(path, w.admin)).toEqual({ status: 400, body: { error: "Malformed request body" } });
      expect(await malformed(path, adminNarrow)).toEqual(OUTSIDE);
      for (const token of ["not-a-token", narrow, alice, app, null]) {
        expect(await malformed(path, token), `${path} ${token}`).toEqual(FORBIDDEN);
      }
    }
  });
});

describe("dimensions and retention", () => {
  it("retention requires start_at and end_at of the OAuth admin", async () => {
    const w = await world();
    const retention = async (body: Record<string, unknown>, token: string | null = w.admin) => {
      const init = json(body);
      const response = await w.h.request("/api/v1/admin/retention", token === null ? init : bearer(token, init));
      return { status: response.status, body: await response.json<unknown>() };
    };
    const day = "2026-10-01";
    // params.require(:start_at), then params.require(:end_at) (retention_controller.rb:21-22), before either is read
    // as a date; U+0085 is blank to Rails.
    for (const body of [{}, { end_at: day }, { start_at: "", end_at: day }, { start_at: " \u0085", end_at: "x" }]) {
      expect(await retention(body), JSON.stringify(body)).toEqual(missing("start_at"));
    }
    for (const body of [{ start_at: day }, { start_at: "yesterday", end_at: "" }, { start_at: day, end_at: null }]) {
      expect(await retention(body), JSON.stringify(body)).toEqual(missing("end_at"));
    }
    // Retention#initialize reads both dates (retention.rb:19-20); Kopje reads them as ISO 8601 only, so the dates
    // Ruby's Date.parse reads leniently answer 422 too. U+FEFF is not blank to Rails, nor a date.
    for (const date of ["October 1, 2026", "2026-10-01T25:00:00Z", "2026-02-30", "yesterday", "\ufeff", "1582-12-31"]) {
      expect(await retention({ start_at: date, end_at: day }), date).toEqual(INVALID_DATE);
      expect(await retention({ start_at: day, end_at: date }), date).toEqual(INVALID_DATE);
    }
    for (const dates of [
      { start_at: day, end_at: "2026-10-02" },
      { keys: ["languages"], start_at: day, end_at: "2026-10-02", frequency: "day" },
      { start_at: "2026-10-01T10:00:00Z", end_at: "2026-10-02T00:00:00+09:00", frequency: "month" },
      { start_at: "2026-10-02", end_at: day, frequency: "nothing" },
    ]) {
      expect(await retention(dates)).toEqual({ status: 200, body: [] });
    }
    // Mastodon 4.7.5's refusal order: anyone but the OAuth admin, then the OAuth admin's token, before the body.
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    const app = await appTokenWith(w.h, "admin:read");
    const narrow = await userToken(w.h, "alice@example.com", "read");
    const adminNarrow = await userToken(w.h, "owner@example.com", "read");
    for (const body of [{}, { start_at: "October 1, 2026", end_at: day }, { start_at: day, end_at: day }]) {
      for (const token of ["not-a-token", narrow, alice, app, null]) {
        expect(await retention(body, token)).toEqual(FORBIDDEN);
      }
      expect(await retention(body, adminNarrow)).toEqual(OUTSIDE);
    }
  });

  it("dimensions answer [] to the OAuth admin and 403 to everyone else", async () => {
    const w = await world();
    const alice = await userToken(w.h, "alice@example.com", ADMIN_SCOPES);
    const path = "/api/v1/admin/dimensions";
    const body = { keys: ["languages"], start_at: "2026-10-01", end_at: "2026-10-02", frequency: "day" };
    expect(await (await w.h.request(path, bearer(w.admin, json(body)))).json()).toEqual([]);
    for (const init of [bearer(alice, json(body)), json(body)]) {
      const response = await w.h.request(path, init);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Forbidden" });
    }
  });
});

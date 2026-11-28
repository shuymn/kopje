import { describe, expect, it } from "vitest";

import { MEDIA_ID_INDEX } from "../src/db/indexes";
import {
  adminMeasure,
  MEASURE_DOMAINS,
  MEASURE_ROWS,
  MEDIA_CHARGE_MAX,
  MEDIA_FILES,
  walkOf,
  walkSql,
} from "../src/domain/admin-measures";
import { STILL_OUTPUT_LIMIT } from "../src/platform/av-bytes";
import { REMOTE_MEDIA_ACCOUNT_INDEX } from "../src/platform/stored-bounds";
import { cachedFile, type Measure, measure, measureInput, remoteAccountsOn } from "./admin-measure-helpers";
import { bearer, json, sql } from "./api-helpers";
import { plannedRun } from "./read-helpers";
import { world, type World } from "./remote-suspension-helpers";

// The measure instance_media_attachments (domain/admin-measures.ts; Mastodon 4.7.5's InstanceMediaAttachmentsMeasure):
// the bytes Kopje's cache holds for a domain's accounts' attachments, what counts, its series, its caps and the
// ledgers it refuses; and D12, which stored times a dated request needs, for this key and the existing ones.

const D = "d.example";
const WALK = new RegExp(`LIMIT ${MEASURE_ROWS + 1}\\)`);
const point = (date: string, value: string) => ({ date, value });
const id = (n: number) => String(n).padStart(18, "0");
const RANGE = { start_at: "2026-10-01", end_at: "2026-10-02" };
// Instants reversed, dates as written ascending: no axis point, nonempty windows.
const EMPTY_AXIS = { start_at: "2026-10-01T23:59:00-12:00", end_at: "2026-10-02T00:00:00+14:00" };

const media = (domain: unknown, extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  keys: ["instance_media_attachments"],
  instance_media_attachments: { domain, ...extra },
  ...top,
});

async function only(w: World, body: Record<string, unknown>): Promise<Measure> {
  const answer = await measure(w, body);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  const measures = answer.body as Measure[];
  expect(measures).toHaveLength(1);
  return measures[0]!;
}

// `n` new accounts on `domain`, their ids.
async function accountsOn(w: World, n: number, domain: string): Promise<string[]> {
  const base = await remoteAccountsOn(w, n, domain);
  return Array.from({ length: n }, (_, i) => id(base + i + 1));
}

const unreadable = {
  status: 422,
  body: { error: "measure instance_media_attachments: stored values not readable; the total is not known" },
};

describe("the measure instance_media_attachments", () => {
  it("count the stored files and icons of the domain's accounts' attachments, a recorded still's bytes included", async () => {
    const w = await world();
    const [a, b] = await accountsOn(w, 2, D);
    const [other] = await accountsOn(w, 1, "other.example");
    // Counted: an image with its animated still (one charge), its thumbnail, a video with a recorded still, and a
    // video whose still is claimed (its STILL_OUTPUT_LIMIT reservation is not counted).
    const image = await cachedFile(w, a!, { charge: 5_000 });
    await cachedFile(w, a!, { kind: "thumbnail", charge: 700, attachment: image.attachment });
    await cachedFile(w, a!, { category: "video", charge: 30_000, still: { state: "stored", charge: 2_000 } });
    await cachedFile(w, b!, {
      category: "video",
      charge: 11_000 + STILL_OUTPUT_LIMIT,
      still: { state: "queued", charge: STILL_OUTPUT_LIMIT, claims: 1 },
    });
    // Not counted: an avatar and a header, each with a stored object; a pending slot its claim's reserved object
    // names; a failed slot; a doomed object; another domain's file.
    await cachedFile(w, a!, { kind: "avatar", charge: 100_000 });
    await cachedFile(w, b!, { kind: "header", charge: 200_000 });
    const pending = await cachedFile(w, b!, { charge: 50_000 });
    await sql(
      w.h.store,
      "UPDATE remote_media SET token = NULL, ext = NULL, stored_at = NULL, due_at = 1 WHERE id = ?",
      pending.slot,
    );
    await sql(
      w.h.store,
      "UPDATE remote_media_objects SET state = 'reserved', content_type = NULL, stored_at = NULL WHERE token = ?",
      pending.token,
    );
    const failed = await cachedFile(w, b!, { kind: "thumbnail", charge: 60_000, attachment: pending.attachment });
    await sql(w.h.store, "DELETE FROM remote_media_objects WHERE token = ?", failed.token);
    await sql(
      w.h.store,
      "UPDATE remote_media SET token = NULL, ext = NULL, stored_at = NULL, failed_at = 1 WHERE id = ?",
      failed.slot,
    );
    await sql(
      w.h.store,
      `INSERT INTO remote_media_objects (token, state, charge, kind, content_type, claimed_at, stored_at, due_at)
			VALUES ('doomed000000000000000000000000000', 'doomed', 999, 'attachment', 'image/png', 1, 1, 1)`,
    );
    await cachedFile(w, other!, { charge: 7 });
    const total = 5_000 + 700 + 30_000 + 11_000;
    const m = await only(w, media(D));
    expect(m).toEqual({
      key: "instance_media_attachments",
      unit: "bytes",
      total: String(total),
      human_value: "45.6 KB",
      data: [],
    });
    expect(Object.keys(m)).toEqual(["key", "unit", "total", "human_value", "data"]);
    expect((await only(w, media("other.example"))).total).toBe("7");
  });

  it("count the bytes a suspended account, an account being deleted and a blocked domain still hold", async () => {
    const w = await world();
    const [suspended, deleting, plain] = await accountsOn(w, 3, "e.example");
    for (const account of [suspended, deleting, plain]) {
      await cachedFile(w, account!, { charge: 1_000 });
    }
    await sql(w.h.store, "UPDATE accounts SET suspended_at = '2026-10-01T00:00:00.000Z' WHERE id = ?", suspended!);
    await sql(w.h.store, "UPDATE accounts SET deleted_at = '2026-10-01T00:00:00.000Z' WHERE id = ?", deleting!);
    const blocked = await w.h.request(
      "/api/v1/admin/domain_blocks",
      bearer(w.admin, json({ domain: "e.example", severity: "suspend" })),
    );
    expect(blocked.status).toBe(200);
    expect(await sql(w.h.store, "SELECT severity FROM instance_domain_blocks WHERE domain = 'e.example'")).toEqual([
      { severity: "suspend" },
    ]);
    expect((await only(w, media("e.example"))).total).toBe("3000");
    // The same accounts' instance_accounts leaves the one being deleted out: the measure of bytes held does not.
    expect((await only(w, { keys: ["instance_accounts"], instance_accounts: { domain: "e.example" } })).total).toBe(
      "2",
    );
  });

  it("add the subdomains' bytes to the total and keep the series to the domain itself", async () => {
    const w = await world();
    const [root] = await accountsOn(w, 1, D);
    const [sub] = await accountsOn(w, 1, "sub.d.example");
    await cachedFile(w, root!, { charge: 1_000, createdAt: "2026-10-01T10:00:00.000Z" });
    await cachedFile(w, sub!, { charge: 300, createdAt: "2026-10-01T11:00:00.000Z" });
    expect(await only(w, media(D, { include_subdomains: true }, RANGE))).toEqual({
      key: "instance_media_attachments",
      unit: "bytes",
      total: "1300",
      human_value: "1.27 KB",
      data: [point("2026-10-01", "1000"), point("2026-10-02", "0")],
    });
    expect((await only(w, media(D, {}, RANGE))).total).toBe("1000");
  });

  it("give per-day sums by the attachment row's created_at, a thumbnail on its file's day", async () => {
    const w = await world();
    const [a] = await accountsOn(w, 1, D);
    const first = await cachedFile(w, a!, { charge: 1_000, createdAt: "2026-10-01T23:59:59.999Z" });
    await cachedFile(w, a!, { kind: "thumbnail", charge: 200, attachment: first.attachment });
    await cachedFile(w, a!, { category: "audio", charge: 500, createdAt: "2026-10-02T00:00:00.000Z" });
    await cachedFile(w, a!, { charge: 50, createdAt: "2026-09-15T00:00:00.000Z" });
    expect(await only(w, media(D, {}, { start_at: "2026-10-01", end_at: "2026-10-03" }))).toMatchObject({
      total: "1750",
      data: [point("2026-10-01", "1200"), point("2026-10-02", "500"), point("2026-10-03", "0")],
    });
  });

  it("answer 0 for a domain with no cached file, and without a walk for an absent or empty domain", async () => {
    const w = await world();
    const [a] = await accountsOn(w, 2, D);
    await cachedFile(w, a!, { kind: "avatar", charge: 10_000 });
    const zero = { key: "instance_media_attachments", unit: "bytes", total: "0", human_value: "0 Bytes" };
    expect(await only(w, media(D))).toEqual({ ...zero, data: [] });
    expect(await only(w, media("nothing.example", {}, RANGE))).toEqual({
      ...zero,
      data: [point("2026-10-01", "0"), point("2026-10-02", "0")],
    });
    // An object without a domain (an empty one is params.require's 400), and an empty domain.
    for (const body of [
      { keys: ["instance_media_attachments"], instance_media_attachments: { include_subdomains: false } },
      media(""),
    ]) {
      expect(await only(w, body)).toEqual({ ...zero, data: [] });
    }
    // The handler reads an absent or empty domain as null: the operation answers without a walk.
    const input = await measureInput(w, {
      key: "instance_media_attachments",
      domain: null,
      includeSubdomains: false,
      period: null,
    });
    const none = await plannedRun(w.h, WALK, adminMeasure, input);
    expect(none.result).toMatchObject({ value: { status: "ok", measure: { total: 0 } } });
    expect(none.plans).toEqual([]);
    const walked = await plannedRun(w.h, WALK, adminMeasure, { ...input, domain: D });
    expect(walked.plans).toHaveLength(1);
  });
});

describe("the stored times a dated request needs (D12)", () => {
  it("instance_media_attachments: none when the axis is empty, the attachment's when it has a point", async () => {
    const w = await world();
    const [a] = await accountsOn(w, 1, D);
    const file = await cachedFile(w, a!, { charge: 4_096 });
    await sql(w.h.store, "UPDATE media_attachments SET created_at = 'now' WHERE id = ?", file.attachment);
    expect(await only(w, media(D, {}, EMPTY_AXIS))).toMatchObject({ total: "4096", human_value: "4 KB", data: [] });
    expect((await only(w, media(D))).total).toBe("4096");
    expect(await measure(w, media(D, {}, RANGE))).toEqual(unreadable);
  });

  it("instance_accounts: an unreadable created_at with an empty axis answers its total", async () => {
    const w = await world();
    await accountsOn(w, 2, D);
    await sql(w.h.store, "UPDATE accounts SET created_at = 'now' WHERE domain = ?", D);
    expect(await only(w, { keys: ["instance_accounts"], instance_accounts: { domain: D }, ...EMPTY_AXIS })).toEqual({
      key: "instance_accounts",
      unit: null,
      total: "2",
      data: [],
    });
    expect(await measure(w, { keys: ["instance_accounts"], instance_accounts: { domain: D }, ...RANGE })).toEqual({
      status: 422,
      body: { error: "measure instance_accounts: stored times not readable; the total is not known" },
    });
  });

  it("new_users: an empty axis still counts its windows, and still needs their times", async () => {
    const w = await world();
    await sql(w.h.store, "UPDATE local_accounts SET created_at = '2026-09-01T00:00:00.000Z'");
    await sql(
      w.h.store,
      "UPDATE local_accounts SET created_at = '2026-10-01T12:00:00.000Z' WHERE account_id = ?",
      w.alice.id,
    );
    expect(await only(w, { keys: ["new_users"], ...EMPTY_AXIS })).toEqual({
      key: "new_users",
      unit: null,
      total: "1",
      previous_total: "0",
      data: [],
    });
    await sql(w.h.store, "UPDATE local_accounts SET created_at = 'now' WHERE account_id = ?", w.bob.id);
    expect(await measure(w, { keys: ["new_users"], ...EMPTY_AXIS })).toEqual({
      status: 422,
      body: { error: "measure new_users: stored times not readable; the total is not known" },
    });
  });
});

describe("the ledgers instance_media_attachments refuses (B1 to B9)", () => {
  // Each fixture: one file on its own domain, made as the writers make it, then changed to the state no writer makes.
  type Fixture = { name: string; make: (w: World, account: string) => Promise<void> };
  const update = (w: World, statement: string, ...params: SqlStorageValue[]) => sql(w.h.store, statement, ...params);
  const fixtures: Fixture[] = [
    {
      name: "B1 no object for the slot's token",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(w, "DELETE FROM remote_media_objects WHERE token = ?", file.token);
      },
    },
    {
      name: "B2 a reserved object",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(
          w,
          "UPDATE remote_media_objects SET state = 'reserved', content_type = NULL, stored_at = NULL WHERE token = ?",
          file.token,
        );
      },
    },
    {
      name: "B3 an object of another slot",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(w, "UPDATE remote_media_objects SET slot_id = 999999 WHERE token = ?", file.token);
      },
    },
    {
      name: "B4 an object of another kind",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(w, "UPDATE remote_media_objects SET kind = 'avatar' WHERE token = ?", file.token);
      },
    },
    {
      name: "B5 no attachment row",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(w, "DELETE FROM media_attachments WHERE id = ?", file.attachment);
      },
    },
    {
      name: "B5 an attachment row of another account",
      make: async (w, account) => {
        const file = await cachedFile(w, account, { charge: 100 });
        await update(w, "UPDATE media_attachments SET account_id = ? WHERE id = ?", w.alice.id, file.attachment);
      },
    },
    {
      name: "B6 a still of a thumbnail",
      make: async (w, account) => {
        await cachedFile(w, account, { kind: "thumbnail", charge: 100, still: { state: "queued", charge: 0 } });
      },
    },
    {
      name: "B6 a still of an image attachment",
      make: async (w, account) => {
        await cachedFile(w, account, { charge: 100, still: { state: "queued", charge: 0 } });
      },
    },
    {
      name: "B6 a still of a video thumbnail",
      make: async (w, account) => {
        await cachedFile(w, account, {
          kind: "thumbnail",
          category: "video",
          charge: 100,
          still: { state: "queued", charge: 0 },
        });
      },
    },
    {
      name: "B7 a queued still charged 400",
      make: async (w, account) => {
        await cachedFile(w, account, {
          category: "video",
          charge: 1_000,
          still: { state: "queued", charge: 400, claims: 1 },
        });
      },
    },
    {
      name: "B7 a queued reservation with no claim",
      make: async (w, account) => {
        await cachedFile(w, account, {
          category: "video",
          charge: 1_000 + STILL_OUTPUT_LIMIT,
          still: { state: "queued", charge: STILL_OUTPUT_LIMIT, claims: 0 },
        });
      },
    },
    {
      // Past the table's CHECK (a queued still with an outcome holds no charge), as an edited Store could hold it.
      name: "B7 a queued reservation with an outcome",
      make: async (w, account) => {
        const file = await cachedFile(w, account, {
          category: "video",
          charge: 1_000 + STILL_OUTPUT_LIMIT,
          still: { state: "queued", charge: STILL_OUTPUT_LIMIT, claims: 1 },
        });
        await update(w, "PRAGMA ignore_check_constraints = 1");
        await update(w, "UPDATE remote_media_stills SET outcome = 'retry' WHERE token = ?", file.token);
        await update(w, "PRAGMA ignore_check_constraints = 0");
      },
    },
    {
      name: "B8 a recorded still charged 0",
      make: async (w, account) => {
        const file = await cachedFile(w, account, {
          category: "video",
          charge: 1_000,
          still: { state: "stored", charge: 1 },
        });
        await update(w, "PRAGMA ignore_check_constraints = 1");
        await update(w, "UPDATE remote_media_stills SET still_charge = 0 WHERE token = ?", file.token);
        await update(w, "PRAGMA ignore_check_constraints = 0");
      },
    },
    {
      name: "B9 a thumbnail past its reservation",
      make: async (w, account) => {
        await cachedFile(w, account, { kind: "thumbnail", charge: 2_097_152 });
      },
    },
    {
      name: "B9 an image past its reservation",
      make: async (w, account) => {
        await cachedFile(w, account, { charge: 18_874_367 });
      },
    },
    {
      name: "B9 a video past its reservation",
      make: async (w, account) => {
        await cachedFile(w, account, { category: "video", charge: 41_943_040 });
      },
    },
    {
      name: "B9 an audio file past its reservation",
      make: async (w, account) => {
        await cachedFile(w, account, { category: "audio", charge: 41_943_040 });
      },
    },
    {
      name: "B9 a thumbnail of a video, which takes no reservation",
      make: async (w, account) => {
        await cachedFile(w, account, { kind: "thumbnail", category: "video", charge: 100 });
      },
    },
    {
      name: "B9 a still charged more than its object",
      make: async (w, account) => {
        await cachedFile(w, account, { category: "video", charge: 3, still: { state: "stored", charge: 5 } });
      },
    },
  ];

  it("answer 422 with or without dates, each check alone", async () => {
    const w = await world();
    for (const [i, fixture] of fixtures.entries()) {
      const domain = `b${i}.example`;
      const [account] = await accountsOn(w, 1, domain);
      // A readable file beside it: the domain answers until the fixture breaks its own.
      await cachedFile(w, account!, { charge: 10 });
      expect((await only(w, media(domain))).total, fixture.name).toBe("10");
      await fixture.make(w, account!);
      expect(await measure(w, media(domain)), fixture.name).toEqual(unreadable);
      expect(await measure(w, media(domain, {}, RANGE)), fixture.name).toEqual(unreadable);
    }
  });

  it("answer each kind's reservation exactly, and an unreadable time only with an axis point", async () => {
    const w = await world();
    const [a] = await accountsOn(w, 1, D);
    // Each pair the cache takes at its reservation (MEDIA_FILES), and a video at its reservation with a recorded
    // still at STILL_OUTPUT_LIMIT: the most one slot counts (MEDIA_CHARGE_MAX).
    let total = 0;
    for (const file of MEDIA_FILES) {
      await cachedFile(w, a!, { kind: file.kind, category: file.category, charge: file.max });
      total += file.max;
    }
    expect(MEDIA_FILES.map((file) => [file.kind, file.category, file.max])).toEqual([
      ["attachment", "image", 18_874_366],
      ["attachment", "video", 41_943_039],
      ["attachment", "audio", 41_943_039],
      ["thumbnail", "image", 2_097_151],
    ]);
    await cachedFile(w, a!, {
      category: "video",
      charge: 41_943_039 + STILL_OUTPUT_LIMIT,
      still: { state: "stored", charge: STILL_OUTPUT_LIMIT },
    });
    expect(MEDIA_CHARGE_MAX).toBe(44_040_191);
    total += MEDIA_CHARGE_MAX;
    expect((await only(w, media(D, {}, RANGE))).total).toBe(String(total));
    // Without dates the time is not read; with an axis point it is.
    const [b] = await accountsOn(w, 1, "t.example");
    const late = await cachedFile(w, b!, { charge: 10 });
    await sql(w.h.store, "UPDATE media_attachments SET created_at = 'now' WHERE id = ?", late.attachment);
    expect((await only(w, media("t.example"))).total).toBe("10");
    expect(await measure(w, media("t.example", {}, RANGE))).toEqual(unreadable);
  });

  it("refuse on the slot's domain and leave the bytes out on the attachment's when the slot names another account's attachment", async () => {
    const w = await world();
    const [owner] = await accountsOn(w, 1, "a.example");
    const [holder] = await accountsOn(w, 1, "b.example");
    await cachedFile(w, owner!, { charge: 100 });
    const moved = await cachedFile(w, holder!, { charge: 5_000 });
    // A hand edit: b.example's slot names an attachment row of a.example's account (no Kopje writer does).
    await sql(w.h.store, "UPDATE media_attachments SET account_id = ? WHERE id = ?", owner!, moved.attachment);
    expect(await measure(w, media("b.example"))).toEqual(unreadable);
    // The attachment owner's domain does not reach the slot: the documented residual (mastodon-deviations.md).
    expect((await only(w, media("a.example"))).total).toBe("100");
  });
});

describe("the walk of instance_media_attachments (RES-7)", () => {
  // Singleton statistics plan media_attachments by a scan without its pin (the plan audit's planning catches that).
  it("pins each index it reads by, and sums at most MEASURE_ROWS * MEDIA_CHARGE_MAX bytes", () => {
    for (const includeSubdomains of [false, true]) {
      const text = walkSql(walkOf("instance_media_attachments", includeSubdomains));
      for (const index of ["accounts_domain_username", REMOTE_MEDIA_ACCOUNT_INDEX, MEDIA_ID_INDEX]) {
        expect(text, `${includeSubdomains} ${index}`).toMatch(new RegExp(`INDEXED BY ${index}\\s`));
      }
    }
    // The SQL sum, the candidate past the cap included, stays a safe integer (humanSize's input).
    expect(MEASURE_ROWS * MEDIA_CHARGE_MAX).toBe(880_803_820_000);
    expect(Number.isSafeInteger((MEASURE_ROWS + 1) * MEDIA_CHARGE_MAX)).toBe(true);
  });
});

describe("the caps of instance_media_attachments", () => {
  it(`count accounts without a file and slots of every kind toward ${MEASURE_ROWS} candidates`, async () => {
    const w = await world();
    const [both, header, pending, ...rest] = await accountsOn(w, MEASURE_ROWS - 1, D);
    expect(rest).toHaveLength(MEASURE_ROWS - 4);
    // `both` holds an avatar and a counted attachment: two candidates; `header` one; `pending` one; the rest one each.
    await cachedFile(w, both!, { kind: "avatar", charge: 10 });
    await cachedFile(w, both!, { charge: 300 });
    await cachedFile(w, header!, { kind: "header", charge: 10 });
    const slot = await cachedFile(w, pending!, { charge: 10 });
    await sql(w.h.store, "DELETE FROM remote_media_objects WHERE token = ?", slot.token);
    await sql(
      w.h.store,
      "UPDATE remote_media SET token = NULL, ext = NULL, stored_at = NULL, due_at = 1 WHERE id = ?",
      slot.slot,
    );
    expect((await only(w, media(D))).total).toBe("300");
    // One more slot of an excluded kind on the same account crosses the cap.
    await cachedFile(w, both!, { kind: "header", charge: 10 });
    expect(await measure(w, media(D))).toEqual({
      status: 422,
      body: {
        error: `too many accounts and cached files to count (more than ${MEASURE_ROWS}); the total is not known`,
      },
    });
  }, 120_000);

  it(`visit at most ${MEASURE_DOMAINS} domains with include_subdomains`, async () => {
    const w = await world();
    const [a] = await accountsOn(w, 1, D);
    await cachedFile(w, a!, { charge: 64 });
    const known = async () =>
      (
        await sql<{ n: number }>(w.h.store, "SELECT count(DISTINCT domain) AS n FROM accounts WHERE domain IS NOT NULL")
      )[0]!.n;
    const pad = async (n: number) =>
      sql(
        w.h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT printf('%018d', 8000000000000 + ?2 + i), 'https://p' || (?2 + i) || '.example/u', 'u', 'p' || (?2 + i) || '.example' FROM n`,
        n,
        await known(),
      );
    await pad(MEASURE_DOMAINS - (await known()));
    expect(await known()).toBe(MEASURE_DOMAINS);
    expect((await only(w, media(D, { include_subdomains: true }))).total).toBe("64");
    await pad(1);
    expect(await measure(w, media(D, { include_subdomains: true }))).toEqual({
      status: 422,
      body: { error: `too many domains to search (more than ${MEASURE_DOMAINS}); the total is not known` },
    });
  }, 120_000);
});

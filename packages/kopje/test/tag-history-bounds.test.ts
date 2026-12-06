import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { ANSWER_BYTES, jsonBytes } from "../src/domain/answer-budget";
import { HASHTAG_LIBRARY_LIMIT, HASHTAG_PUBLIC_WINDOW, search } from "../src/domain/search";
import { MAX_TAG_LENGTH, TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { TAG_NAME_JSON_BYTES } from "../src/domain/tag-bounds";
import { featuredTagSuggestions, followedTags, LISTED_HISTORY_ROWS, MAX_FOLLOWED_TAGS } from "../src/domain/tags";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, bearer, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { lengthenKeys } from "./domain-block-helpers";
import { plannedRun, rowsRead, scansOf, staleStatistics } from "./read-helpers";
import { act, community, getJson, type User } from "./status-helpers";

type Tag = { name: string; history: { day: string; uses: string; accounts: string }[] };

// RES-3, RES-7.

const ORIGIN = "https://kopje.test";
const PRESENT = { origin: ORIGIN };
const C = "\u0001";
const DIGITS = (n: number) => "9".repeat(n);
const HOUR = 3_600_000;
const AT = NOW + 12 * HOUR;
const FOLLOWED_PAGE = 200;
const SEARCH_PAGE = 40;
const SUGGESTIONS = 10;

const LISTED_TAG_MAX = jsonBytes({
  id: DIGITS(19),
  name: C.repeat(MAX_TAG_LENGTH),
  url: `${ORIGIN}/tags/${"%XX".repeat(TAG_NAME_BYTES)}`,
  history: Array.from({ length: 7 }, () => ({
    day: DIGITS(10),
    uses: String(LISTED_HISTORY_ROWS),
    accounts: String(LISTED_HISTORY_ROWS),
  })),
  following: false,
  featuring: false,
});

const SEARCH_TAG_MAX = jsonBytes({
  id: DIGITS(19),
  name: "\uFFFD".repeat(TAG_NAME_BYTES),
  url: `${ORIGIN}/tags/${"%EF%BF%BD".repeat(TAG_NAME_BYTES)}`,
  history: Array.from({ length: 7 }, () => ({
    day: DIGITS(10),
    uses: String(LISTED_HISTORY_ROWS),
    accounts: String(LISTED_HISTORY_ROWS),
  })),
  following: false,
  featuring: false,
});

describe("the listed Tag maximum (RES-3)", () => {
  it("derives the maximum from the name bounds and the cap, a full page within an answer", () => {
    expect(jsonBytes(C.repeat(MAX_TAG_LENGTH)) - 2).toBe(TAG_NAME_JSON_BYTES);
    expect(LISTED_TAG_MAX).toBe(5070);
    expect(LISTED_TAG_MAX).toBeLessThanOrEqual(0.85 * ANSWER_BYTES);
    for (const page of [FOLLOWED_PAGE, SEARCH_PAGE, SUGGESTIONS]) {
      expect(page * (LISTED_TAG_MAX + 1) + 1).toBeLessThanOrEqual(ANSWER_BYTES);
    }
  });

  it("derives the search maximum from the raw bound, a full page within an answer, and a malformed fill within it", async () => {
    expect(SEARCH_TAG_MAX).toBe(12_750);
    expect(SEARCH_PAGE * (SEARCH_TAG_MAX + 1) + 1).toBeLessThanOrEqual(ANSWER_BYTES);
    const h = await community(["alice"]);
    const { alice } = h.users;
    await runInDurableObject(h.store, (_instance, state) => {
      const s = state.storage.sql;
      const id = String(BigInt(NOW + HOUR) << 16n);
      s.exec(
        "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, 'https://kopje.test/ap/o/x', ?, 'public', ?)",
        id,
        alice.id,
        new Date(NOW + HOUR).toISOString(),
      );
      // "cat" and 253 overlong four-byte sequences (F0 80 80 80): 256 characters to SQLite in 1,015 bytes, each
      // sequence four U+FFFD as decoded.
      const name = new Uint8Array(3 + 253 * 4);
      name.set([0x63, 0x61, 0x74]);
      for (let i = 0; i < 253; i++) {
        name.set([0xf0, 0x80, 0x80, 0x80], 3 + i * 4);
      }
      s.exec("INSERT INTO status_tags (status_id, name, public) VALUES (?, CAST(? AS TEXT), 1)", id, name.buffer);
    });
    const { body } = await getJson<{ hashtags: Tag[] }>(h, "/api/v2/search?q=cat&type=hashtags", alice.token);
    expect(body.hashtags).toHaveLength(1);
    expect(body.hashtags[0]?.history[0]?.uses).toBe("1");
    const unit = jsonBytes(body.hashtags[0]);
    console.log(JSON.stringify({ event: "search-tag-fill", unit, max: SEARCH_TAG_MAX }));
    expect(unit).toBeLessThanOrEqual(SEARCH_TAG_MAX);
  });

  it("presents a page of 200 imported follows, 196 of maximal names, within it, leaving out those past the bounds", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // The follow operation refuses a name past the bound (a 1,000-unit name Tag::HASHTAG_NAME_RE takes).
    const long = await act(h, alice, `/api/v1/tags/${encodeURIComponent("猫".repeat(1000))}/follow`);
    expect(long.status).toBe(422);
    const wide = (i: number) => String.fromCodePoint(0x20000 + i) + "\u{20001}".repeat(MAX_TAG_LENGTH - 1);
    const escaping = (i: number) => C.repeat(MAX_TAG_LENGTH - 1) + String.fromCodePoint(0x20000 + i);
    await runInDurableObject(h.store, (_instance, state) => {
      const s = state.storage.sql;
      const insert = (name: string | ArrayBuffer) =>
        s.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, CAST(? AS TEXT))", alice.id, name);
      // Past the bounds, as an import may hold them: too many bytes, too many code points, malformed bytes, a NUL.
      insert("x".repeat(TAG_NAME_BYTES + 1));
      insert("y".repeat(MAX_TAG_LENGTH + 1));
      insert(new Uint8Array(300).fill(0x80).buffer);
      insert(new Uint8Array([0x61, 0x00, 0x62]).buffer);
      for (let i = 0; i < FOLLOWED_PAGE - 4; i++) {
        insert(i % 2 === 0 ? wide(i) : escaping(i));
      }
      const base = BigInt(NOW + HOUR) << 16n;
      s.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT CAST(CAST(?2 AS INTEGER) + i AS TEXT), 'https://kopje.test/ap/o/m' || i, ?3, 'public', ?4 FROM n`,
        LISTED_HISTORY_ROWS + 1,
        String(base),
        alice.id,
        new Date(NOW + HOUR).toISOString(),
      );
      s.exec(
        "INSERT INTO status_tags (status_id, name, public) SELECT id, ?, 1 FROM statuses WHERE uri GLOB 'https://kopje.test/ap/o/m*'",
        escaping(FOLLOWED_PAGE - 5),
      );
    });
    const response = await h.request("/api/v1/followed_tags?limit=200", bearer(alice.token));
    expect(response.status).toBe(200);
    const body = await response.json<{ name: string; history: { uses: string }[] }[]>();
    expect(body).toHaveLength(FOLLOWED_PAGE - 4);
    expect(body[0]?.history[0]?.uses).toBe(String(LISTED_HISTORY_ROWS));
    const unit = Math.max(...body.map(jsonBytes));
    console.log(JSON.stringify({ event: "listed-tag-fill", unit, page: jsonBytes(body), max: LISTED_TAG_MAX }));
    expect(unit).toBeLessThanOrEqual(LISTED_TAG_MAX);
    expect(jsonBytes(body)).toBeLessThanOrEqual(FOLLOWED_PAGE * (LISTED_TAG_MAX + 1) + 1);
    const next = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    expect(next).toBeDefined();
    const rest = await h.request(new URL(next!).pathname + new URL(next!).search, bearer(alice.token));
    expect(await rest.json()).toEqual([]);
    const all = (await sql<{ n: number }>(h.store, "SELECT count(*) AS n FROM tag_follows"))[0]?.n;
    expect(all).toBe(FOLLOWED_PAGE);
  }, 60_000);
});

async function adversarial(h: Pick<ApiHarness, "store">, authors: "mixed" | "available") {
  await runInDurableObject(h.store, (_instance, state) => {
    const s = state.storage.sql;
    const at = "2026-10-01T00:00:00.000Z";
    s.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
			INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
			SELECT 'blocked' || i || '.example', 'suspend', ?1, ?1 FROM n`,
      at,
    );
    s.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
			INSERT INTO accounts (id, uri, username, domain, suspended_at, suspension_source)
			SELECT CAST(500000000000000000 + i AS TEXT), 'https://h.i.j.k.l.m.n' || i || '.example/users/u', 'u' || i,
				CASE WHEN ?2 AND i < 100 AND i % 4 = 1 THEN 'a.b.c.d.e.f.blocked' || i || '.example'
					ELSE 'a.b.c.d.e.f.g' || i || '.example' END,
				CASE WHEN ?2 AND i < 100 AND i % 4 = 3 THEN ?1 END, CASE WHEN ?2 AND i < 100 AND i % 4 = 3 THEN 'account' END
			FROM n`,
      at,
      authors === "mixed" ? 1 : 0,
    );
  });
}

async function tagUses(
  h: Pick<ApiHarness, "store">,
  names: readonly string[],
  per: number,
  options: { from: number; prefix: string; author?: string },
) {
  await runInDurableObject(h.store, (_instance, state) => {
    const s = state.storage.sql;
    s.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(CAST(?2 AS INTEGER) + i * 65536 AS TEXT), ?3 || i,
				COALESCE(?4, CAST(500000000000000000 + (i % 100) AS TEXT)), 'public',
				strftime('%Y-%m-%dT%H:%M:%fZ', ?5 / 1000.0 + i / 1000.0, 'unixepoch') FROM n`,
      names.length * per,
      String(BigInt(options.from) << 16n),
      options.prefix,
      options.author ?? null,
      options.from,
    );
    s.exec(
      `INSERT INTO status_tags (status_id, name, public)
			SELECT id, ?2 ->> ('$[' || (CAST(substr(uri, length(?1) + 1) AS INTEGER) % CAST(?3 AS INTEGER)) || ']'), 1
			FROM statuses WHERE uri GLOB ?1 || '*'`,
      options.prefix,
      JSON.stringify(names),
      names.length,
    );
  });
}

const names = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(3, "0")}`);

function expectCapped(tags: readonly Tag[], accounts: number) {
  for (const tag of tags) {
    expect(tag.history.map((day) => [Number(day.uses), Number(day.accounts)])).toEqual([
      [LISTED_HISTORY_ROWS, accounts],
      ...Array.from({ length: 6 }, () => [0, 0]),
    ]);
  }
}

async function credential(user: User) {
  return { tokenHash: await sha256Hex(user.token), scope: "read" as const, now: AT };
}

describe("the history reads of the lists (RES-7)", () => {
  it("reads a bounded number of rows per counted use, whatever the authors", async () => {
    const cost = async (authors: "mixed" | "available") => {
      const read = async (per: number) => {
        const h = await community(["alice"]);
        await adversarial(h, authors);
        await act(h, h.users.alice, "/api/v1/tags/tag000/follow");
        if (per > 0) {
          await tagUses(h, ["tag000"], per, { from: NOW + HOUR, prefix: "https://w.example/" });
        }
        return rowsRead(h, followedTags, {
          credential: await credential(h.users.alice),
          page: { limit: 40 },
          present: PRESENT,
        });
      };
      const none = await read(0);
      const full = await read(LISTED_HISTORY_ROWS);
      const beyond = await read(LISTED_HISTORY_ROWS * 10);
      return { none, full, beyond, perUse: (full - none) / LISTED_HISTORY_ROWS };
    };
    const mixed = await cost("mixed");
    const available = await cost("available");
    console.log(JSON.stringify({ event: "tag-history-unit-cost", mixed, available }));
    for (const measured of [mixed, available]) {
      expect(measured.beyond).toBe(measured.full);
      expect(measured.perUse).toBeLessThanOrEqual(25);
    }
  }, 120_000);

  it("reads the same rows per use when the authors' keys have 40 labels", async () => {
    const h = await community(["alice"]);
    await adversarial(h, "mixed");
    await act(h, h.users.alice, "/api/v1/tags/tag000/follow");
    await tagUses(h, ["tag000"], LISTED_HISTORY_ROWS, { from: NOW + HOUR, prefix: "https://w.example/" });
    const read = async () =>
      rowsRead(h, followedTags, { credential: await credential(h.users.alice), page: { limit: 40 }, present: PRESENT });
    const eight = await read();
    await lengthenKeys(h.store);
    const forty = await read();
    console.log(JSON.stringify({ event: "tag-history-long-keys", eight, forty }));
    expect(forty).toBe(eight);
  }, 120_000);

  it(`reads within its ceiling for ${FOLLOWED_PAGE} imported follows, the same past the cap`, async () => {
    const read = async (per: number) => {
      const h = await community(["alice"]);
      await adversarial(h, "available");
      const followed = names("tag", FOLLOWED_PAGE);
      await sql(
        h.store,
        "INSERT INTO tag_follows (account_id, name) SELECT ?1, value FROM json_each(?2)",
        h.users.alice.id,
        JSON.stringify(followed),
      );
      await tagUses(h, followed, per, { from: NOW + HOUR, prefix: "https://w.example/" });
      const input = { credential: await credential(h.users.alice), page: { limit: FOLLOWED_PAGE }, present: PRESENT };
      const result = await runInDurableObject(h.store, (_instance, state) =>
        followedTags.run(state.storage.sql, input),
      );
      if (result.status !== "ok") {
        throw new Error(result.status);
      }
      expect(result.value.items.map((tag) => tag.name)).toEqual([...followed].toReversed());
      expectCapped(result.value.items, 1);
      return rowsRead(h, followedTags, input);
    };
    const few = await read(LISTED_HISTORY_ROWS + 1);
    const many = await read(LISTED_HISTORY_ROWS * 10);
    console.log(JSON.stringify({ event: "followed-tags-cost", few, many }));
    expect(many).toBe(few);
    expect(many).toBeLessThanOrEqual(90_000);
    expect(FOLLOWED_PAGE).toBeGreaterThan(MAX_FOLLOWED_TAGS);
  }, 300_000);

  it(`reads within its ceiling for ${SEARCH_PAGE} hashtags found, its windows full, the same past the cap`, async () => {
    const read = async (per: number) => {
      const h = await community(["alice"]);
      const { alice } = h.users;
      await adversarial(h, "available");
      const found = names("tag", SEARCH_PAGE);
      await tagUses(h, found, 13, { from: NOW + HOUR / 2, prefix: "https://kopje.test/ap/o/own", author: alice.id });
      await tagUses(h, found, 39, { from: NOW + (3 * HOUR) / 4, prefix: "https://p.example/" });
      await tagUses(h, found, per, { from: NOW + HOUR, prefix: "https://w.example/" });
      const pool = (part: number) =>
        `SELECT id FROM statuses WHERE uri GLOB 'https://p.example/*' AND reblog_of_id IS NULL
				ORDER BY id LIMIT 520 OFFSET ${part * 520}`;
      await sql(
        h.store,
        `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
				SELECT CAST(CAST(id AS INTEGER) + 1 AS TEXT), uri || '/boost', ?1, id, 'public', published_at FROM statuses
				WHERE id IN (${pool(0)})`,
        alice.id,
      );
      for (const [part, table] of [
        [1, "favourites"],
        [2, "bookmarks"],
      ] as const) {
        await sql(h.store, `INSERT INTO ${table} (account_id, status_id) SELECT ?1, id FROM (${pool(part)})`, alice.id);
      }
      const candidates = await sql<{ n: number }>(
        h.store,
        `SELECT count(*) AS n FROM (
					SELECT id FROM (SELECT id FROM statuses WHERE account_id = ?1 AND reblog_of_id IS NULL ORDER BY id DESC LIMIT 500)
					UNION SELECT id FROM (SELECT reblog_of_id AS id FROM statuses WHERE account_id = ?1 AND reblog_of_id IS NOT NULL
						ORDER BY reblog_of_id DESC LIMIT 500)
					UNION SELECT id FROM (SELECT status_id AS id FROM favourites WHERE account_id = ?1 ORDER BY status_id DESC LIMIT 500)
					UNION SELECT id FROM (SELECT status_id AS id FROM bookmarks WHERE account_id = ?1 ORDER BY status_id DESC LIMIT 500))
				`,
        alice.id,
      );
      const window = await sql<{ n: number }>(
        h.store,
        `SELECT count(*) AS n FROM (SELECT id FROM statuses WHERE visibility = 'public' AND reblog_of_id IS NULL
					ORDER BY id DESC LIMIT 2000) WHERE id NOT IN (SELECT id FROM statuses WHERE account_id = ?1)
					AND id NOT IN (SELECT reblog_of_id FROM statuses WHERE account_id = ?1 AND reblog_of_id IS NOT NULL)
					AND id NOT IN (SELECT status_id FROM favourites WHERE account_id = ?1)
					AND id NOT IN (SELECT status_id FROM bookmarks WHERE account_id = ?1)`,
        alice.id,
      );
      expect([candidates[0]?.n, window[0]?.n]).toEqual([4 * HASHTAG_LIBRARY_LIMIT, HASHTAG_PUBLIC_WINDOW]);
      const input = {
        credential: await credential(h.users.alice),
        query: "tag",
        types: ["hashtags" as const],
        limit: SEARCH_PAGE,
        offset: 0,
        following: false,
        localDomain: "kopje.test",
        present: PRESENT,
      };
      const result = await runInDurableObject(h.store, (_instance, state) => search.run(state.storage.sql, input));
      if (result.status !== "ok") {
        throw new Error(result.status);
      }
      expect(result.value.hashtags.map((tag) => tag.name)).toEqual(found);
      expectCapped(result.value.hashtags, 5);
      return rowsRead(h, search, input);
    };
    const few = await read(50);
    const many = await read(500);
    console.log(JSON.stringify({ event: "hashtag-search-cost", few, many }));
    expect(many).toBe(few);
    expect(many).toBeLessThanOrEqual(115_000);
  }, 300_000);

  it(`reads within its ceiling for ${SUGGESTIONS} suggestions from 1,000 own statuses, the same past the cap`, async () => {
    const read = async (others: number) => {
      const h = await community(["alice"]);
      await adversarial(h, "available");
      const suggested = names("tag", SUGGESTIONS);
      await tagUses(h, suggested, 100, {
        from: NOW + HOUR,
        prefix: "https://kopje.test/ap/o/own",
        author: h.users.alice.id,
      });
      await tagUses(h, suggested, others, { from: NOW + 2 * HOUR, prefix: "https://w.example/" });
      const input = { credential: await credential(h.users.alice), present: PRESENT };
      const result = await runInDurableObject(h.store, (_instance, state) =>
        featuredTagSuggestions.run(state.storage.sql, input),
      );
      if (result.status !== "ok") {
        throw new Error(result.status);
      }
      expect(result.value.map((tag) => tag.name)).toEqual(suggested);
      expectCapped(result.value, 10);
      return rowsRead(h, featuredTagSuggestions, input);
    };
    const few = await read(LISTED_HISTORY_ROWS + 1);
    const many = await read(LISTED_HISTORY_ROWS * 10);
    console.log(JSON.stringify({ event: "tag-suggestions-cost", few, many }));
    expect(many).toBe(few);
    expect(many).toBeLessThanOrEqual(9000);
  }, 300_000);

  it("seeks the capped range and each status by id, the Store grown after ANALYZE", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    await act(h, alice, "/api/v1/tags/tag000/follow");
    await tagUses(h, ["tag000"], 3, { from: NOW + HOUR, prefix: "https://kopje.test/ap/o/s", author: alice.id });
    const input = { credential: await credential(alice), page: { limit: 40 }, present: PRESENT };
    const run = () => plannedRun(h, /ORDER BY t\.status_id DESC LIMIT \?3/, followedTags, input);
    const { before, after } = await staleStatistics(h, {
      capture: () => run(),
      grow: async () => {
        await adversarial(h, "available");
        await tagUses(h, ["tag000"], 2000, { from: NOW + 2 * HOUR, prefix: "https://w.example/" });
        await tagUses(h, ["tag000"], 5000, { from: NOW - 30 * 24 * HOUR, prefix: "https://o.example/" });
        await tagUses(h, ["other"], 20_000, { from: NOW + 3 * HOUR, prefix: "https://u.example/" });
      },
    });
    expect(before.plans).toHaveLength(1);
    expect(after.plans).toHaveLength(1);
    const { plan } = after.plans[0]!;
    console.log(JSON.stringify({ event: "listed-history-plan", plan }));
    expect(plan).toContain("SEARCH t USING COVERING INDEX status_tags_public (name=? AND status_id>?)");
    expect(plan).toContain("SEARCH s USING INDEX sqlite_autoindex_statuses_1 (id=?)");
    expect(scansOf(plan, ["t", "s"])).toEqual([]);
  }, 120_000);
});

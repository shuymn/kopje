import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { rowHeapBytes } from "../src/db/sql";
import { readOperation } from "../src/domain/operation";
import {
  candidateTags,
  TREND_LINK_CANDIDATES,
  TREND_LINK_COPIES,
  TREND_ROW_CAPS,
  TREND_TAG_GROUPS,
  TREND_STATUS_CANDIDATES,
  TREND_TAG_CANDIDATES,
  TREND_TAG_ROWS,
  TREND_WINDOW,
  trendsRound,
} from "../src/domain/trends";
import type { StoreStub } from "../src/platform/store-client";
import { CARD_TEXTS, CARD_URL_LIMIT, LINK_DOMAIN_BYTES, MAX_TREND_LINKS } from "../src/platform/stored-bounds";
import { migratedStore } from "./helpers";
import { type SqlRow, observedSql } from "./read-helpers";
import {
  AT,
  authors,
  DAY,
  HOUR,
  linkPosts,
  round,
  storedLink,
  setTrendSetting,
  TODAY,
  type TrendStatus,
  trendStatuses,
  trendTags,
  uses,
  YESTERDAY,
} from "./trend-helpers";

// RES-7, RES-3.

const candidates = readOperation<{ now: number }, string[]>((db, { now }) => candidateTags(db, now).map((c) => c.key));

async function observedRound(store: StoreStub, seen: (rows: readonly SqlRow[], query: string) => void, now = AT) {
  return runInDurableObject(store, (_instance, state) =>
    trendsRound.run(observedSql(state.storage.sql, seen), { now }),
  );
}

const CANDIDATES = /WITH w AS MATERIALIZED/;

// Newer than everything else.
function filler(by: string, count: number, tags: (i: number) => readonly string[] = () => []): TrendStatus[] {
  return Array.from({ length: count }, (_, i) => ({
    author: by,
    published: TODAY + 6 * HOUR + Math.floor(i / 1000),
    seq: (i % 1000) + 1,
    tags: tags(i),
  }));
}

describe("the round’s windows (RES-7)", () => {
  it.each([
    [TREND_WINDOW - 5, true],
    [TREND_WINDOW - 4, false],
  ])(
    "counts the 4,000th newest public original and not the 4,001st (%i newer)",
    async (newer, counted) => {
      const store = await migratedStore();
      const a = await authors(store, 6);
      await setTrendSetting(store, "trendable_by_default", true);
      await trendStatuses(store, [...uses(a.slice(0, 5), ["tag"], TODAY + HOUR), ...filler(a[5]!, newer)]);
      await round(store);
      expect((await trendTags(store)).map((t) => t.name)).toEqual(counted ? ["tag"] : []);
    },
    60_000,
  );

  it("reads the 100th hashtag of a status by name and not the 101st", async () => {
    const store = await migratedStore();
    const a = await authors(store, 5);
    await setTrendSetting(store, "trendable_by_default", true);
    const names = Array.from({ length: 101 }, (_, i) => `a${String(i).padStart(3, "0")}`);
    await trendStatuses(store, uses(a, names, TODAY + HOUR));
    await round(store);
    const stored = (await trendTags(store)).map((t) => t.name);
    expect(stored).toContain("a099");
    expect(stored).not.toContain("a100");
  });

  // 7,995 or 7,996 filler rows come before the five uses, so the fifth is the 8,000th row or the 8,001st.
  it.each([
    [TREND_TAG_ROWS - 5, true],
    [TREND_TAG_ROWS - 4, false],
  ])(
    "reads the 8,000th raw hashtag row and not the 8,001st (%i before)",
    async (before, counted) => {
      const store = await migratedStore();
      const a = await authors(store, 6);
      await setTrendSetting(store, "trendable_by_default", true);
      const full = Math.floor(before / 100);
      const rest = before - full * 100;
      await trendStatuses(store, [
        ...uses(a.slice(0, 5), ["cut"], TODAY + HOUR),
        ...filler(a[5]!, full + 1, (i) =>
          Array.from({ length: i < full ? 100 : rest }, (_, j) => `f${String(i * 100 + j).padStart(5, "0")}`),
        ),
      ]);
      await round(store);
      expect((await trendTags(store)).some((t) => t.name === "cut")).toBe(counted);
    },
    60_000,
  );

  // With it newest, 7,895 filler rows and the five uses make 8,000.
  it("lets one imported status crowd at most 100 raw places", async () => {
    const store = await migratedStore();
    const a = await authors(store, 6);
    await setTrendSetting(store, "trendable_by_default", true);
    const [big] = await trendStatuses(store, [{ author: a[5]!, published: TODAY + 7 * HOUR }]);
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
				INSERT INTO status_tags (status_id, name, public) SELECT ?1, 'Foo' || i, 1 FROM n`,
        big!,
      );
    });
    await trendStatuses(store, [
      ...uses(a.slice(0, 5), ["cut"], TODAY + HOUR),
      ...filler(a[5]!, 79, (i) =>
        Array.from({ length: i < 78 ? 100 : 95 }, (_, j) => `f${String(i * 100 + j).padStart(5, "0")}`),
      ),
    ]);
    await round(store);
    expect((await trendTags(store)).some((t) => t.name === "cut")).toBe(true);
  }, 60_000);

  it("scores the 400 hashtags with the most accounts today and not a 401st", async () => {
    const store = await migratedStore();
    const a = await authors(store, 5);
    const names = Array.from({ length: TREND_TAG_CANDIDATES + 1 }, (_, i) => `t${String(i).padStart(3, "0")}`);
    const statuses = a.flatMap((author, i) =>
      Array.from({ length: 5 }, (_, j) => ({
        author,
        published: TODAY + HOUR + i,
        seq: j,
        tags: names.slice(j * 100, j * 100 + 100),
      })),
    );
    await trendStatuses(store, statuses);
    const returned = await runInDurableObject(store, (_instance, state) =>
      candidates.run(state.storage.sql, { now: AT }),
    );
    const hex = (name: string) =>
      [...new TextEncoder().encode(name)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
    expect(returned).toEqual(names.slice(0, TREND_TAG_CANDIDATES).map(hex));
  }, 60_000);

  // normalizeTag folds é to e, so a name not in its own normalized form never trends.
  it("keeps unrepresentable keys out of the candidates", async () => {
    const store = await migratedStore();
    const a = await authors(store, 6);
    await setTrendSetting(store, "trendable_by_default", true);
    const ids = await trendStatuses(store, [
      ...uses(a.slice(0, 5), ["ok", "\u00e9", "e\u0301", "カフェ"], TODAY + HOUR),
      // A status's first 100 hashtags are read.
      ...a.flatMap((author, i) => [0, 1, 2, 3].map((j) => ({ author, published: TODAY + 2 * HOUR + i, seq: 1 + j }))),
    ]);
    await runInDurableObject(store, (_instance, state) => {
      for (const [k, id] of ids.slice(5).entries()) {
        state.storage.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
					INSERT INTO status_tags (status_id, name, public)
					SELECT ?1, CAST(x'C0' || printf('%03d', ?2 * 100 + i) AS TEXT), 1 FROM n`,
          id,
          k % 4,
        );
      }
    });
    let groups = 0;
    await runInDurableObject(store, (_instance, state) => {
      const watched = observedSql(state.storage.sql, (rows, query) => {
        if (CANDIDATES.test(query)) {
          groups = rows.length;
        }
      });
      candidates.run(watched, { now: AT });
    });
    expect(groups).toBe(404);
    const returned = await runInDurableObject(store, (_instance, state) =>
      candidates.run(state.storage.sql, { now: AT }),
    );
    expect(returned).toHaveLength(2);
    await round(store);
    expect((await trendTags(store)).map((t) => t.name).toSorted()).toEqual(["ok", "カフェ"].toSorted());
  }, 60_000);

  it("scores the 400 statuses with the most boosts and favourites and not a 401st", async () => {
    const store = await migratedStore();
    const a = await authors(store, TREND_STATUS_CANDIDATES + 1);
    await setTrendSetting(store, "trendable_by_default", true);
    const ids = await trendStatuses(
      store,
      a.map((author, i) => ({ author, published: AT - HOUR, seq: i, favourites: 1000 - i })),
    );
    let window: string[] = [];
    await observedRound(store, (rows, query) => {
      if (/LIMIT 400\) c/.test(query)) {
        window = rows.map((r) => r.id as string);
      }
    });
    expect(window).toHaveLength(TREND_STATUS_CANDIDATES);
    expect(window).not.toContain(ids.at(-1));
  }, 60_000);
});

describe("what the round holds (RES-3)", () => {
  // The statement returns at most TREND_TAG_GROUPS groups, none of them under 5 accounts.
  it("returns no group of one-use names when every name is distinct and maximal", async () => {
    const store = await migratedStore();
    const [a] = await authors(store, 1);
    const name = (i: number) => String.fromCodePoint(0x20000 + i) + "\u{20001}".repeat(255);
    expect(new TextEncoder().encode(name(0)).length).toBe(1024);
    await trendStatuses(
      store,
      Array.from({ length: TREND_WINDOW }, (_, i) => ({
        author: a!,
        published: TODAY + HOUR + Math.floor(i / 1000),
        seq: i % 1000,
        tags: [name(2 * i), name(2 * i + 1)],
      })),
    );
    let returned = -1;
    await observedRound(store, (rows, query) => {
      if (CANDIDATES.test(query)) {
        returned = rows.length;
      }
    });
    expect(returned).toBe(0);
  }, 120_000);

  // The heaviest rows each read can return; a cap one byte below stops the round.
  it("meters the round’s rows within TREND_ROW_CAPS.round", async () => {
    const store = await migratedStore();
    const a = await authors(store, 650);
    await setTrendSetting(store, "trendable_by_default", true);
    const name = (i: number) => String.fromCodePoint(0x20000 + i) + "\u{20001}".repeat(255);
    const tags = Array.from({ length: TREND_TAG_GROUPS }, (_, i) => name(i));
    await trendStatuses(
      store,
      a.slice(0, 5).flatMap((author, i) =>
        Array.from({ length: TREND_TAG_GROUPS / 100 }, (_, j) => ({
          author,
          published: TODAY + HOUR + i,
          seq: j,
          tags: tags.slice(j * 100, j * 100 + 100),
        })),
      ),
    );
    await runInDurableObject(store, (_instance, state) => {
      for (let i = 0; i < 250; i++) {
        state.storage.sql.exec(
          "INSERT INTO trend_tags (name, score, max_score, max_score_at) VALUES (?, 0.5, 0.5, ?)",
          name(2000 + i),
          new Date(AT - HOUR).toISOString(),
        );
      }
    });
    const ids = await trendStatuses(
      store,
      a.map((author, i) => ({ author, published: AT - HOUR, seq: 100 + i, favourites: 10 })),
    );
    await runInDurableObject(store, (_instance, state) => {
      for (const [i, id] of ids.slice(0, 250).entries()) {
        state.storage.sql.exec("INSERT INTO trend_statuses (status_id, account_id, score) VALUES (?, ?, 1)", id, a[i]!);
      }
    });
    // ASCII texts at their read bounds, so they present.
    const host = Array.from({ length: 127 }, () => "a").join(".");
    expect(host).toHaveLength(LINK_DOMAIN_BYTES);
    const link = (i: number) => {
      const head = `https://${host}/${String(i).padStart(3, "0")}/`;
      return head + "x".repeat(CARD_URL_LIMIT - head.length);
    };
    const copy = {
      language: "mn-Mong",
      title: "x".repeat(CARD_TEXTS.title - 2),
      description: "x".repeat(CARD_TEXTS.description - 2),
      provider: "x".repeat(CARD_TEXTS.provider_name - 2),
    };
    const older = (i: number) => YESTERDAY - 3 * DAY + i * 10;
    for (let i = 0; i < TREND_LINK_CANDIDATES; i++) {
      await linkPosts(store, a.slice(0, 5), link(i), TODAY + 2 * HOUR + i * 10, { copy });
      await linkPosts(store, a.slice(5, TREND_LINK_COPIES), link(i), older(i), { copy });
    }
    for (let j = 0; j < MAX_TREND_LINKS; j++) {
      const i = TREND_LINK_CANDIDATES + j;
      await linkPosts(store, a.slice(0, TREND_LINK_COPIES), link(i), older(i), { copy });
      await storedLink(store, link(i), 0.5, 0.5, AT - HOUR, { domain: host, language: "mn-Mong" });
    }
    // The round's transaction rolls back.
    const cap = TREND_ROW_CAPS.round;
    TREND_ROW_CAPS.round = cap - 1;
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(round(store)).rejects.toThrow(/passed/);
    } finally {
      TREND_ROW_CAPS.round = cap;
      warn.mockRestore();
    }
    let heap = 0;
    await observedRound(store, (rows, query) => {
      if (/^\s*(WITH|SELECT)/.test(query) && !/instance_settings/.test(query)) {
        heap += rows.reduce((sum, row) => sum + rowHeapBytes(row), 0);
      }
    });
    console.log(JSON.stringify({ event: "trends-round-heap", heap, cap }));
    expect(heap).toBe(cap);
    expect(cap).toBe(33_855_900);
  }, 120_000);
});

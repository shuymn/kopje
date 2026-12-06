import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { selectSql } from "../src/db/columns";
import { Db, rowHeapBytes, RowMeter } from "../src/db/sql";
import { ACCOUNT_COLUMN_MAP, MOVED_ACCOUNT_CAPS, MOVED_ACCOUNT_COLUMNS } from "../src/domain/account-columns";
import { PROFILE_URL_LIMIT } from "../src/domain/accounts";
import { ADMIN_EMAIL_COLUMNS, LOCAL_EMAIL_COLUMNS } from "../src/domain/admin-authority";
import { type VisibleStatusId, visibleSql } from "../src/domain/audience";
import { INSTANCE_DOMAIN_SQL } from "../src/domain/instance-domain";
import { listGroupedNotifications } from "../src/domain/notification-groups";
import { MAX_REMOTE_OPTIONS, MAX_STATUS_MEDIA, MAX_STATUS_MENTION_ROWS } from "../src/domain/status-bounds";
import {
  type ChunkPlan,
  PAGE_CHUNKS,
  presentation,
  presentStatusesWithin,
  type Quote,
} from "../src/domain/status-presenter";
import {
  hydrateQueries,
  OWN_VOTE_COLUMNS,
  PER_ROW_SORTS,
  POLL_COLUMN_MAP,
  STATUS_FROM,
  statusRowBoundSql,
} from "../src/domain/status-rows";
import { statusContext } from "../src/domain/statuses";
import type { StoreStub } from "../src/platform/store-client";
import { MAX_TAGGED_COLLECTIONS } from "../src/platform/stored-bounds";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, seedAccount, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { ACCOUNT_EMOJIS_FULL, STATUS_EMOJIS_FULL } from "./emoji-fixtures";
import { freshStore } from "./helpers";
import { runs } from "./policy-world";
import {
  plannedSql,
  type PlannedStatement,
  remoteAccounts,
  scansOf,
  staleStatistics,
  watchedCursor,
} from "./read-helpers";
import { community } from "./status-helpers";
import {
  boundsOf,
  build,
  type Fixture,
  fixture,
  type Item,
  MOVED_KINDS,
  nextId,
  observedPresentation,
  planCounts,
  plannedFilterRows,
  type Read,
  recordingSql,
  ORIGIN,
  heap,
  rowsOf,
  VIEWER_NOW,
} from "./status-row-fixtures";

// RES-3, "Heap at 8 MiB per answer" in docs/threat-model.md: a chunk past the meter's cap (a fault in R) is read again
// one status at a time. The chunks never change the answer.

const TINY: Item = { kind: "status", text: 10, wide: false, mentions: 0, tags: 0, media: 0, poll: 0, viewer: false };

const itemArb = fc.record({
  kind: fc.constantFrom("status", "quote", "boost", "boostOfQuote"),
  text: fc.integer({ min: 0, max: 40_000 }),
  wide: fc.boolean(),
  mentions: fc.integer({ min: 0, max: MAX_STATUS_MENTION_ROWS }),
  tags: fc.integer({ min: 0, max: 80 }),
  media: fc.integer({ min: 0, max: 5 }),
  poll: fc.integer({ min: 0, max: MAX_REMOTE_OPTIONS }),
  viewer: fc.boolean(),
  collections: fc.integer({ min: 0, max: MAX_TAGGED_COLLECTIONS }),
  // A boost's original or a quoted status may be local under a remote top level.
  local: fc.boolean(),
  originalLocal: fc.boolean(),
  quotedLocal: fc.boolean(),
  moved: fc.constantFrom(undefined, ...MOVED_KINDS),
}) satisfies fc.Arbitrary<Item>;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the cursor (RES-3)", () => {
  it("steps lazily, one row ahead: a meter stops the statement at the row past its cap", async () => {
    const result = await runInDurableObject(freshStore(), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE t (i INTEGER PRIMARY KEY)");
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO t SELECT i FROM n",
      );
      // workerd reads one row ahead of the one it returns (rowsRead is 2 after the first), so the 4,999th step fails.
      const cursor = sql.exec<{ i: number; v: string }>(
        "SELECT i, CASE WHEN i = 5000 THEN json('not json') ELSE 'x' END AS v FROM t ORDER BY i",
      );
      const first = cursor.next();
      const readAfterOne = cursor.rowsRead;
      let stepped = 1;
      let failure = "";
      try {
        const rows = cursor[Symbol.iterator]();
        while (!rows.next().done) {
          stepped++;
        }
      } catch (error) {
        failure = String(error);
      }
      // A meter stops a statement at the row past its cap, the rest never read.
      const db = new Db(sql).metered(new RowMeter(10 * rowHeapBytes({ i: 1 })));
      let metered = 0;
      try {
        const rows = db.iterate("SELECT i FROM t ORDER BY i")[Symbol.iterator]();
        while (!rows.next().done) {
          metered++;
        }
      } catch {
        // RowCapExceeded
      }
      return { first: first.value, readAfterOne, stepped, failure, metered };
    });
    expect(result.first).toEqual({ i: 1, v: "x" });
    expect(result.readAfterOne).toBeLessThanOrEqual(2);
    expect(result.stepped).toBe(4_998);
    expect(result.failure).toContain("malformed JSON");
    expect(result.metered).toBe(10);
  });
});

describe("R bounds the rows of a status (RES-3)", () => {
  it("is at least the meter's count of each status alone and of each chunk, for mixed sizes", async () => {
    // The OAuth admin's lookup (the Owner role) is read by one chunk of each answer.
    const { h, f } = await fixture({ admin: true, statics: true, apps: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const small: ChunkPlan = { target: 256 * 1024, cap: 256 * 1024 };
    await fc.assert(
      fc.asyncProperty(fc.array(itemArb, { minLength: 1, maxLength: 12 }), async (items) => {
        const result = await runInDurableObject(h.store, (_instance, state) => {
          // So each plan reads a chunk of several.
          const ids = [TINY, TINY, ...items].map((item) => build(state.storage.sql, f, item));
          // The viewer's filter names statuses only once an item has had `viewer`, so it may be none.
          const bounds = boundsOf(state, f.viewer, ids, plannedFilterRows(state, f.viewer));
          const alone = observedPresentation(state, f.viewer, ids, 1);
          const whole = observedPresentation(state, f.viewer, ids, ids.length);
          const planned = [small, PAGE_CHUNKS].map((plan) => ({
            plan,
            ...observedPresentation(state, f.viewer, ids, plan),
          }));
          return {
            alone: alone.segments.map((s) => ({ id: s.ids[0]!, heap: heap(rowsOf(s.reads)) })),
            aloneItems: alone.items,
            bounds: [...bounds],
            whole: whole.items,
            planned: planned.map((p) => ({
              plan: p.plan,
              items: p.items,
              segments: p.segments.map((s) => ({
                ids: s.ids,
                heap: heap(rowsOf(s.reads)),
              })),
            })),
          };
        });
        const bounds = new Map(result.bounds);
        for (const { id, heap } of result.alone) {
          expect(heap).toBeLessThanOrEqual(bounds.get(id)!);
        }
        expect(result.aloneItems).toEqual(result.whole);
        for (const { plan, items, segments } of result.planned) {
          expect(items).toEqual(result.whole);
          for (const segment of segments) {
            expect(segment.heap).toBeLessThanOrEqual(segment.ids.reduce((sum, id) => sum + bounds.get(id)!, 0));
          }
          const several = segments.filter((segment) => segment.ids.length > 1);
          expect(several.length).toBeGreaterThan(0);
          expect(
            several.map((segment) => segment.ids.reduce((sum, id) => sum + bounds.get(id)!, 0) <= plan.target),
          ).toEqual(several.map(() => true));
        }
      }),
      runs(8),
    );
    // R missed no term: the backstop never fired.
    expect(warn).not.toHaveBeenCalled();
  }, 600_000);

  it("is at least the meter's count of a 2,048-byte actor id with a short status uri, a NULL and a 2 MiB actor document", async () => {
    const { h, f } = await fixture();
    const result = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const ids: string[] = [];
      for (const raw of [null, JSON.stringify({ attachment: [], padding: "p".repeat(2 * 1024 * 1024 - 40) })]) {
        const author = nextId();
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, raw) VALUES (?1, ?2, 'a' || ?1, 'remote.example', ?3)",
          author,
          `https://remote.example/users/${"u".repeat(2048 - 29)}`.slice(0, 2048 - author.length) + author,
          raw,
        );
        const id = nextId();
        sql.exec(
          "INSERT INTO statuses (id, uri, account_id, visibility, content, published_at) VALUES (?, 'u:1' || ?, ?, 'public', '', ?)",
          id,
          id,
          author,
          VIEWER_NOW,
        );
        ids.push(id);
      }
      const bounds = boundsOf(state, f.viewer, ids, 0);
      const alone = observedPresentation(state, f.viewer, ids, 1);
      return alone.segments.map((s) => ({
        heap: heap(rowsOf(s.reads)),
        bound: bounds.get(s.ids[0]!)!,
        uri: rowsOf(s.reads).find((row) => "author_uri" in row)?.author_uri,
      }));
    });
    expect(result.map((r) => (r.uri as string).length)).toEqual([2048, 2048]);
    for (const { heap, bound } of result) {
      expect(heap).toBeLessThanOrEqual(bound);
    }
  });
});

describe("the OAuth admin's lookup (RES-3)", () => {
  // adminAccountIdOnce is keyed on the operation's root Db; R counts that read for each item.
  it("is read once per answer, in a later metered chunk, within R and without the backstop", async () => {
    const { h, f } = await fixture({ admin: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const small: ChunkPlan = { target: 64 * 1024, cap: 64 * 1024 };
    const kinds = ["status", "quote", "boost", "boostOfQuote"] as const;
    const result = await runInDurableObject(h.store, (_instance, state) => {
      // Remote authors first, so the first chunks read no lookup.
      const ids = Array.from({ length: 24 }, (_, i) =>
        build(state.storage.sql, f, {
          kind: kinds[i % 4]!,
          text: 4000,
          wide: false,
          mentions: 0,
          tags: 0,
          media: 0,
          poll: 0,
          viewer: false,
          local: i >= 8,
          originalLocal: i >= 8,
          quotedLocal: i >= 8,
        }),
      );
      const bounds = boundsOf(state, f.viewer, ids, 1);
      const planned = observedPresentation(state, f.viewer, ids, small);
      const whole = observedPresentation(state, f.viewer, ids, ids.length);
      const lookup = (read: Read) =>
        read.query.includes(selectSql(ADMIN_EMAIL_COLUMNS)) || read.query.includes(selectSql(LOCAL_EMAIL_COLUMNS));
      return {
        same: JSON.stringify(planned.items) === JSON.stringify(whole.items),
        lookups: planned.reads.filter(lookup).length,
        at: planned.segments.flatMap((segment, i) => (segment.reads.some(lookup) ? [i] : [])),
        chunks: planned.segments.map((segment) => ({
          size: segment.ids.length,
          heap: heap(rowsOf(segment.reads)),
          r: segment.ids.reduce((sum, id) => sum + bounds.get(id)!, 0),
        })),
        roles: planned.items.map((status) => ({ id: status.account.id, roles: status.account.roles })),
      };
    });
    expect(result.same).toBe(true);
    // The setting row and the local scan, once.
    expect(result.lookups).toBe(2);
    expect(result.at).toHaveLength(1);
    expect(result.at[0]).toBeGreaterThan(0);
    expect(result.chunks.filter((chunk) => chunk.size > 1).length).toBeGreaterThan(1);
    for (const chunk of result.chunks) {
      expect(chunk.heap).toBeLessThanOrEqual(chunk.r);
    }
    expect(warn).not.toHaveBeenCalled();
    for (const { id, roles } of result.roles) {
      expect(roles).toEqual(
        id === f.viewer ? [{ id: "3", name: "Owner", color: "" }] : f.locals.includes(id) ? [] : undefined,
      );
    }
    expect(result.roles.some(({ roles }) => roles?.length === 1)).toBe(true);
    expect(result.roles.some(({ roles }) => roles === undefined)).toBe(true);
  }, 120_000);
});

// Each case on a cold Db, after one small remote status so that the chunk of the two is metered.
describe("the OAuth admin's lookup for a nested local author (RES-3)", () => {
  const cases: [string, Item][] = [
    ["a remote boost of a local status", { ...TINY, kind: "boost", originalLocal: true }],
    ["a remote quote of a local status", { ...TINY, kind: "quote", quotedLocal: true }],
    ["a remote boost of a remote quote of a local status", { ...TINY, kind: "boostOfQuote", quotedLocal: true }],
  ];
  it.each(cases)(
    "counts it for %s",
    async (_name, item) => {
      const { h, f } = await fixture({ admin: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const result = await runInDurableObject(h.store, (_instance, state) => {
        const ids = [build(state.storage.sql, f, TINY), build(state.storage.sql, f, item)];
        const bounds = boundsOf(state, f.viewer, ids, 1);
        const planned = observedPresentation(state, f.viewer, ids, PAGE_CHUNKS);
        const [segment] = planned.segments;
        const nested = planned.items[1]!;
        const shown = item.kind === "quote" ? nested : nested.reblog!;
        const author = item.kind === "boost" ? shown.account : (shown.quote as Quote).quoted_status!.account;
        return {
          segments: planned.segments.map((s) => s.ids.length),
          lookups: segment!.reads.filter((read) => read.query.includes(selectSql(LOCAL_EMAIL_COLUMNS))).length,
          heap: heap(rowsOf(segment!.reads)),
          r: ids.reduce((sum, id) => sum + bounds.get(id)!, 0),
          top: nested.account.roles,
          author: { id: author.id, roles: author.roles },
        };
      });
      expect(result.segments).toEqual([2]);
      expect(result.lookups).toBe(1);
      expect(result.heap).toBeLessThanOrEqual(result.r);
      expect(warn).not.toHaveBeenCalled();
      expect(result.top).toBeUndefined();
      expect(f.locals).toContain(result.author.id);
      expect(result.author.roles).toEqual(result.author.id === f.viewer ? [{ id: "3", name: "Owner", color: "" }] : []);
    },
    120_000,
  );
});

describe("a page of many small rows (RES-3)", () => {
  it("plans 40 boosts of statuses with 200 mentions and 70 hashtags without the backstop", async () => {
    const { h, f } = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runInDurableObject(h.store, (_instance, state) => {
      const item: Item = {
        kind: "boost",
        text: 50,
        wide: false,
        mentions: 200,
        tags: 70,
        media: 0,
        poll: 0,
        viewer: false,
      };
      const ids = Array.from({ length: 40 }, () => build(state.storage.sql, f, item));
      const bounds = boundsOf(state, f.viewer, ids, 1);
      const planned = observedPresentation(state, f.viewer, ids, PAGE_CHUNKS);
      const whole = observedPresentation(state, f.viewer, ids, ids.length);
      return {
        same: JSON.stringify(planned.items) === JSON.stringify(whole.items),
        chunks: planned.segments.map((s) => ({
          size: s.ids.length,
          heap: heap(rowsOf(s.reads)),
          r: s.ids.reduce((sum, id) => sum + bounds.get(id)!, 0),
        })),
      };
    });
    expect(result.same).toBe(true);
    expect(result.chunks.length).toBeGreaterThan(1);
    for (const chunk of result.chunks) {
      expect(chunk.heap).toBeLessThanOrEqual(chunk.r);
      expect(chunk.r).toBeLessThanOrEqual(PAGE_CHUNKS.target);
    }
    expect(warn).not.toHaveBeenCalled();
    console.info(`R ÷ meter, many small rows: ${result.chunks.map((c) => (c.r / c.heap).toFixed(3)).join(", ")}`);
  }, 120_000);
});

describe("the hydrate queries (RES-3)", () => {
  async function rich(): Promise<{ h: ApiHarness; f: Fixture; ids: string[] }> {
    const { h, f } = await fixture({ admin: true });
    const base: Item = {
      kind: "status",
      text: 300,
      wide: true,
      mentions: 3,
      tags: 5,
      media: 2,
      poll: 3,
      viewer: true,
      collections: 2,
    };
    const ids = await runInDurableObject(h.store, (_instance, state) => [
      ...(["status", "quote", "boost", "boostOfQuote"] as const).map((kind) =>
        build(state.storage.sql, f, { ...base, kind }),
      ),
      build(state.storage.sql, f, { ...base, local: true }),
      ...MOVED_KINDS.map((moved) => build(state.storage.sql, f, { ...base, moved })),
    ]);
    return { h, f, ids };
  }

  // instanceDomainOf is a hydrate query of its own: two bytes a byte (rowHeapSql), and nothing for a status that tags
  // none.
  it("count the instance's domain in R for a status that tags a collection", async () => {
    const { h, f } = await fixture();
    const grown = await runInDurableObject(h.store, (_instance, state) => {
      const ids = [build(state.storage.sql, f, { ...TINY, collections: 1 }), build(state.storage.sql, f, TINY)];
      const before = boundsOf(state, f.viewer, ids, 0);
      state.storage.sql.exec("UPDATE instance_settings SET value = value || ? WHERE name = 'domain'", "x".repeat(100));
      const after = boundsOf(state, f.viewer, ids, 0);
      return ids.map((id) => after.get(id)! - before.get(id)!);
    });
    expect(grown).toEqual([200, 0]);
  });

  // observedPresentation hydrates over a view of the Store's handle (storeSqlView), so the tagged collections are
  // decided as the Store decides them.
  it("decides the tagged collections over an observed handle as the Store does", async () => {
    const { h, f } = await fixture();
    const seen = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const ids = [build(sql, f, { ...TINY, collections: 1 }), build(sql, f, { ...TINY, collections: 1 })];
      const tagged = (id: string) =>
        sql
          .exec<{ c: string; o: string }>(
            `SELECT c.id AS c, c.account_id AS o FROM status_collections s JOIN collections c ON c.id = s.collection_id
						WHERE s.status_id = ?`,
            id,
          )
          .one();
      const valid = tagged(ids[0]!);
      const same = tagged(ids[1]!);
      sql.exec("UPDATE accounts SET uri = ?, domain = 'kopje.test' WHERE id = ?", `${ORIGIN}/users/${same.o}`, same.o);
      sql.exec(
        "UPDATE collections SET uri = ?, url = ? WHERE id = ?",
        `${ORIGIN}/users/${same.o}/collections/${same.c}`,
        `${ORIGIN}/c/${same.c}`,
        same.c,
      );
      const { items, reads, segments } = observedPresentation(state, f.viewer, ids, ids.length);
      return {
        chunks: segments.length,
        domainReads: reads.filter((read) => read.query === INSTANCE_DOMAIN_SQL).length,
        shown: items.map((item) => item.tagged_collections.map((collection) => collection.id)),
        expected: [[valid.c], []],
      };
    });
    expect(seen.shown).toEqual(seen.expected);
    expect({ chunks: seen.chunks, domainReads: seen.domainReads }).toEqual({ chunks: 1, domainReads: 1 });
  });

  it("take their columns from the registered maps (drift)", async () => {
    const { h, f, ids } = await rich();
    const reads = await runInDurableObject(h.store, (_instance, state) =>
      observedPresentation(state, f.viewer, ids, PAGE_CHUNKS).reads.map((read) => ({
        query: read.query,
        columns: [...new Set(read.rows.flatMap((row) => Object.keys(row)))],
      })),
    );
    const used = new Set<string>();
    for (const { query, columns } of reads) {
      if (query === statusRowBoundSql()) {
        continue;
      }
      const entry = Object.entries(hydrateQueries()).find(([, map]) => query.includes(selectSql(map)));
      expect(entry, query).toBeDefined();
      used.add(entry![0]);
      expect(columns.filter((column) => !(column in entry![1]))).toEqual([]);
    }
    expect([...used].toSorted()).toEqual(Object.keys(hydrateQueries()).toSorted());
  });

  // An imported row: MOVED_ACCOUNT_CAPS, in UTF-16 code units as RowMeter counts them.
  it("read a moved-to account within its declared caps, whatever the row stores", async () => {
    const { h, f } = await fixture();
    const measured = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const id = build(sql, f, { ...TINY, moved: "remote" });
      const target = sql
        .exec<{ t: string }>(
          "SELECT a.moved_to_account_id AS t FROM statuses s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?",
          id,
        )
        .one().t;
      // F0 then continuation bytes is one character to SQLite's length and substr, so the display name's stored cut
      // keeps it whole.
      const malformed = new Uint8Array([0xf0, ...Array.from({ length: 64 * 1024 }, () => 0x80)]).buffer;
      const url = `https://new.example/${"x".repeat(PROFILE_URL_LIMIT - "https://new.example/".length)}`;
      sql.exec(
        `UPDATE accounts SET uri = ?2, username = CAST(?3 AS TEXT), display_name = CAST(?3 AS TEXT), url = ?4,
					avatar_url = ?4, header_url = ?4, created_at = CAST(?3 AS TEXT), actor_type = ?5,
					followers_count = 9223372036854775807, emojis = ?6 WHERE id = ?1`,
        target,
        `https://new.example/${"u".repeat(64 * 1024)}`,
        malformed,
        url,
        "T".repeat(64 * 1024),
        ACCOUNT_EMOJIS_FULL,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES (?, ?, ?, 'public', '', CAST(? AS TEXT))`,
        nextId(),
        `https://new.example/s/${target}`,
        target,
        malformed,
      );
      const read = observedPresentation(state, f.viewer, [id], PAGE_CHUNKS).reads.filter((r) =>
        r.query.includes(selectSql(MOVED_ACCOUNT_COLUMNS.columns)),
      );
      return read.flatMap((r) => r.rows);
    });
    expect(measured).toHaveLength(1);
    const [row] = measured;
    for (const [column, value] of Object.entries(row!)) {
      const units = typeof value === "string" ? value.length : 0;
      expect(units, column).toBeLessThanOrEqual(MOVED_ACCOUNT_CAPS[column as keyof typeof MOVED_ACCOUNT_CAPS]);
    }
    expect(heap(measured)).toBeLessThanOrEqual(MOVED_ACCOUNT_COLUMNS.rowHeap);
  });

  it("sort no chunk-wide payload: a temporary B-tree only for ids or one row (plan)", async () => {
    const { h, f, ids } = await rich();
    const plans = await runInDurableObject(h.store, (_instance, state) => {
      const reads = observedPresentation(state, f.viewer, ids, PAGE_CHUNKS).reads;
      return reads
        .filter((read) => read.query !== statusRowBoundSql())
        .map((read) => {
          // The per-row aggregates allowed by name are left out; what remains may sort ids only.
          let query = read.query;
          for (const { query: name, column } of PER_ROW_SORTS) {
            const expression = (hydrateQueries()[name] as Record<string, string>)[column]!;
            query = query.replaceAll(expression, "NULL");
          }
          const plan = state.storage.sql
            .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...read.params)
            .toArray()
            .map((row) => row.detail);
          return { query, temp: plan.filter((detail) => detail.includes("TEMP B-TREE")) };
        });
    });
    for (const { query, temp } of plans) {
      expect(
        temp.filter(
          (detail) =>
            detail !== "USE TEMP B-TREE FOR DISTINCT" &&
            // Own votes are sorted by id: ids and choices only, no payload.
            !(detail === "USE TEMP B-TREE FOR ORDER BY" && query.includes(selectSql(OWN_VOTE_COLUMNS.columns))),
        ),
        query,
      ).toEqual([]);
      // Or the two host names of one account (visibleSql's domain suspension check).
      for (const match of query.matchAll(
        /DISTINCT\s+(?:value\b|CASE pv\.n WHEN 1 THEN rtrim\(\w+\.domain, '\.'\))?/g,
      )) {
        expect(match[0], query).not.toMatch(/^DISTINCT\s+$/);
      }
    }
    // The allowed aggregates do sort, one row's value at a time.
    expect(ACCOUNT_COLUMN_MAP.attachment).toContain("ORDER BY");
    expect(POLL_COLUMN_MAP.options).toContain("ORDER BY");
  });

  // 3 Misskey-shaped emoji per status, 2 per author.
  const ordinary = (emojis: Item["emojis"]): Item[] =>
    Array.from({ length: 40 }, (_, i) => ({
      kind: i % 2 === 0 ? "quote" : "status",
      text: 200,
      wide: false,
      mentions: 1,
      tags: 1,
      media: 0,
      poll: 0,
      viewer: false,
      emojis,
    }));
  const misskeyShaped = (n: number) =>
    JSON.stringify(
      Array.from({ length: n }, (_, i) => [
        `emoji_${String(i).padStart(10, "0")}`,
        `https://media.misskey.example/files/${crypto.randomUUID()}.webp`,
      ]),
    );

  // With the emoji its R passes PAGE_CHUNKS' target; without them it reads in one chunk.
  it("read an ordinary page of 40 statuses in the chunks its R plans, one chunk without emoji", async () => {
    const { h, f } = await fixture();
    const counts = await runInDurableObject(h.store, (_instance, state) => {
      const items = ordinary({ status: misskeyShaped(3), author: misskeyShaped(2) });
      const ids = items.map((item) => build(state.storage.sql, f, item));
      const plain = ordinary(undefined).map((item) => build(state.storage.sql, f, item));
      const planned = observedPresentation(state, f.viewer, ids, PAGE_CHUNKS);
      const plainPlanned = observedPresentation(state, f.viewer, plain, PAGE_CHUNKS);
      // status-presenter.ts statusStream.
      const filterRows = plannedFilterRows(state, f.viewer);
      const bounds = (of: string[], rows: number) => {
        const r = boundsOf(state, f.viewer, of, rows);
        return of.map((id) => r.get(id)!);
      };
      const sum = (of: string[], rows = 1) => bounds(of, rows).reduce((a, b) => a + b, 0);
      const counted = (observed: ReturnType<typeof observedPresentation>) => ({
        queries: observed.reads.length,
        windows: observed.reads.filter((read) => read.query === statusRowBoundSql()).length,
        chunks: observed.segments.length,
      });
      return {
        page: counted(planned),
        packed: packed(bounds(ids, filterRows)),
        plain: counted(plainPlanned),
        plainPacked: packed(bounds(plain, filterRows)),
        sum: sum(ids),
        planned: sum(ids, filterRows),
        plainSum: sum(plain),
        plainPlanned: sum(plain, filterRows),
        shown: planned.items.map((status) => status.emojis.length),
      };
    });
    console.info(
      `R of the ordinary page: ${counts.sum} for 40 statuses (${counts.planned} as planned) in ${counts.page.chunks} chunks of ${counts.page.queries} queries; ` +
        `${counts.plainSum} without emoji (${counts.plainPlanned} as planned) in ${counts.plain.chunks} chunk of ${counts.plain.queries} queries`,
    );
    expect(counts.shown).toEqual(Array.from({ length: 40 }, () => 3));
    // Without emoji: one chunk, 13 queries for the statuses and one each for cachedImagesOf, featureApprovalReads and
    // taggedCollectionsOf.
    expect(counts.plainPlanned).toBeLessThanOrEqual(PAGE_CHUNKS.target);
    expect([counts.plain.windows, counts.plain.chunks, counts.plainPacked]).toEqual([1, 1, 1]);
    expect(counts.plain.queries).toBeLessThanOrEqual(13 + 3);
    expect(counts.page.windows).toBe(1);
    expect(counts.page.chunks).toBe(counts.packed);
    expect(counts.page.queries).toBeLessThanOrEqual(
      counts.page.windows + counts.page.chunks * (counts.plain.queries - counts.plain.windows),
    );
  });

  // One window of R (40 of R_WINDOW's 80), its chunks each within the target, as few as the target allows.
  it("read a saturated page of 40 statuses in planned chunks", async () => {
    const { h, f } = await fixture();
    const warn = vi.spyOn(console, "warn");
    const result = await runInDurableObject(h.store, (_instance, state) => {
      const plain = ordinary(undefined).map((item) => build(state.storage.sql, f, item));
      const one = observedPresentation(state, f.viewer, plain, PAGE_CHUNKS);
      const items = ordinary({ status: STATUS_EMOJIS_FULL, author: ACCOUNT_EMOJIS_FULL });
      const ids = items.map((item) => build(state.storage.sql, f, item));
      const planned = observedPresentation(state, f.viewer, ids, PAGE_CHUNKS);
      const bounds = boundsOf(state, f.viewer, ids, 1);
      return {
        oneChunk: { queries: one.reads.length, chunks: one.segments.length },
        queries: planned.reads.length,
        windows: planned.reads.filter((read) => read.query === statusRowBoundSql()).length,
        chunks: planned.segments.map((segment) => segment.ids.reduce((sum, id) => sum + bounds.get(id)!, 0)),
        bounds: [...bounds.values()],
        ids: planned.segments.flatMap((segment) => segment.ids),
        expected: ids,
      };
    });
    const { target } = PAGE_CHUNKS;
    const max = Math.max(...result.bounds);
    const sum = result.bounds.reduce((a, b) => a + b, 0);
    console.info(
      `R of the saturated page: ${sum} for 40 statuses, at most ${max} each, in ${result.chunks.length} chunks of ${result.chunks.join(", ")}`,
    );
    expect(result.ids).toEqual(result.expected);
    expect(result.oneChunk.chunks).toBe(1);
    expect(result.windows).toBe(1);
    expect(max).toBeLessThan(target);
    for (const chunk of result.chunks) {
      expect(chunk).toBeLessThanOrEqual(target);
    }
    // A chunk closes only when the next status would pass the target, so each but the last holds more than
    // target − R_max.
    expect(result.chunks.length).toBeLessThanOrEqual(1 + Math.floor(sum / (target - max)));
    expect(result.queries).toBeLessThanOrEqual(result.windows + result.chunks.length * (result.oneChunk.queries - 1));
    expect(warn).not.toHaveBeenCalledWith(expect.objectContaining({ event: "kopje.presenter.row-cap-exceeded" }));
  }, 120_000);
});

// RES-3: statuses each a little more than half the target pair at a target 64 KiB larger and stand alone at
// PAGE_CHUNKS. The logged figures are what docs/threat-model.md quotes.
describe("the chunk target at its threshold workload (RES-3)", () => {
  const LARGER: ChunkPlan = { target: PAGE_CHUNKS.target + 64 * 1024, cap: PAGE_CHUNKS.cap + 64 * 1024 };
  const LOW = PAGE_CHUNKS.target / 2;
  const HIGH = LARGER.target / 2;
  const kib = (plan: ChunkPlan) => `${plan.target / 1024} KiB`;

  it("hydrates 80 statuses just past half of the page target one at a time, and in pairs 64 KiB above it", async () => {
    const { h, f } = await fixture();
    const warn = vi.spyOn(console, "warn");
    const result = await runInDurableObject(h.store, (_instance, state) => {
      const item = (text: number): Item => ({
        kind: "status",
        text,
        wide: false,
        mentions: MAX_STATUS_MENTION_ROWS,
        tags: 0,
        media: 0,
        poll: 0,
        viewer: false,
      });
      const r = (text: number) => {
        const id = build(state.storage.sql, f, item(text));
        return boundsOf(state, f.viewer, [id], 1).get(id)!;
      };
      // R grows with the text.
      const middle = (LOW + HIGH) / 2;
      let [low, high] = [0, 120_000];
      while (low < high) {
        const text = Math.ceil((low + high) / 2);
        if (r(text) <= middle) {
          low = text;
        } else {
          high = text - 1;
        }
      }
      const ids = Array.from({ length: 80 }, () => build(state.storage.sql, f, item(low)));
      const bounds = [...boundsOf(state, f.viewer, ids, 1).values()];
      const visible = ids as VisibleStatusId[];
      const options = { origin: ORIGIN, viewer: { accountId: f.viewer, now: VIEWER_NOW } };
      const present = (plan: ChunkPlan) => {
        const db = new Db(state.storage.sql);
        return presentStatusesWithin(db, presentation(db, visible, options), visible, Infinity, true, plan).items;
      };
      const counted = (plan: ChunkPlan) => {
        const observed = observedPresentation(state, f.viewer, ids, plan);
        return {
          chunks: observed.segments.length,
          queries: observed.reads.length,
          windows: observed.reads.filter((read) => read.query === statusRowBoundSql()).length,
          items: observed.items.length,
        };
      };
      // Alternate runs, so neither plan gains from the other's warm cache.
      const ms = { atPage: 0, atLarger: 0 };
      const RUNS = 10;
      for (let i = 0; i < RUNS; i++) {
        for (const [name, plan] of [
          ["atPage", PAGE_CHUNKS],
          ["atLarger", LARGER],
        ] as const) {
          const start = performance.now();
          expect(present(plan)).toHaveLength(80);
          ms[name] += (performance.now() - start) / RUNS;
        }
      }
      return {
        text: low,
        bounds,
        atPage: { ...counted(PAGE_CHUNKS), ms: ms.atPage },
        atLarger: { ...counted(LARGER), ms: ms.atLarger },
      };
    });
    for (const bound of result.bounds) {
      expect(bound).toBeGreaterThan(LOW);
      expect(bound).toBeLessThanOrEqual(HIGH);
    }
    expect(PAGE_CHUNKS).toEqual({ target: 392 * 1024, cap: 392 * 1024 });
    expect([result.atPage.chunks, result.atLarger.chunks]).toEqual([80, 40]);
    expect([result.atPage.items, result.atLarger.items]).toEqual([80, 80]);
    expect([result.atPage.windows, result.atLarger.windows]).toEqual([1, 1]);
    const perChunk = (r: typeof result.atPage) => (r.queries - r.windows) / r.chunks;
    expect(perChunk(result.atPage)).toBeLessThanOrEqual(perChunk(result.atLarger));
    expect(result.atPage.ms).toBeGreaterThan(0);
    expect(result.atLarger.ms).toBeGreaterThan(0);
    console.info(
      `Threshold workload: 80 statuses of R ${Math.min(...result.bounds)} to ${Math.max(...result.bounds)} (text ${result.text}); ` +
        `${kib(PAGE_CHUNKS)}: ${result.atPage.chunks} chunks, ${result.atPage.queries} statements, ${result.atPage.ms.toFixed(1)} ms; ` +
        `${kib(LARGER)}: ${result.atLarger.chunks} chunks, ${result.atLarger.queries} statements, ${result.atLarger.ms.toFixed(1)} ms`,
    );
    expect(warn).not.toHaveBeenCalledWith(expect.objectContaining({ event: "kopje.presenter.row-cap-exceeded" }));
  }, 300_000);
});

describe("the order of the rows of a status (RES-3)", () => {
  it("shows hashtags, attachments, mentions and own votes in the order SQLite gave them", async () => {
    const { h, f } = await fixture();
    const shown = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const id = build(sql, f, {
        kind: "status",
        text: 10,
        wide: false,
        mentions: 0,
        tags: 0,
        media: 0,
        poll: 0,
        viewer: false,
      });
      const author = sql
        .exec<{ account_id: string }>("SELECT account_id FROM statuses WHERE id = ?", id)
        .one().account_id;
      // U+FFE0 sorts before U+20000 by UTF-8 bytes; UTF-16 code units order them the other way.
      for (const name of ["\u{20000}b", "\uffe0a", "zc", "Ab"]) {
        sql.exec("INSERT INTO status_tags (status_id, name, public) VALUES (?, ?, 1)", id, name);
      }
      // Two at position 0, written with the higher id first.
      const media = [nextId(), nextId(), nextId()];
      for (const [mediaId, position] of [
        [media[2]!, 0],
        [media[1]!, 1],
        [media[0]!, 0],
      ] as const) {
        sql.exec(
          `INSERT INTO media_attachments (id, account_id, status_id, position, type, url)
					VALUES (?, ?, ?, ?, 'image', 'https://remote.example/m.png')`,
          mediaId,
          author,
          id,
          position,
        );
      }
      for (const account of [f.mentioned[2]!, f.mentioned[0]!, f.mentioned[1]!]) {
        sql.exec(
          "INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id) VALUES (?, ?, 0, 0, ?)",
          id,
          account,
          author,
        );
      }
      // In the order cast, not by choice.
      sql.exec(
        `INSERT INTO polls (status_id, options, tallies, multiple, votes_count, voters_count, expires_at)
				VALUES (?, '["a","b","c"]', '[1,1,1]', 1, 3, 1, ?)`,
        id,
        new Date(NOW + 86_400_000).toISOString(),
      );
      for (const choice of [2, 0, 1]) {
        sql.exec(
          "INSERT INTO poll_votes (poll_id, account_id, choice, generation, created_at) VALUES (?, ?, ?, 0, ?)",
          id,
          f.viewer,
          choice,
          VIEWER_NOW,
        );
      }
      const [status] = observedPresentation(state, f.viewer, [id], PAGE_CHUNKS).items;
      return {
        tags: status!.tags.map((tag) => tag.name),
        media: status!.media_attachments.map((attachment) => attachment.id),
        mentions: status!.mentions.map((mention) => mention.id),
        votes: status!.poll?.own_votes,
        expected: { media: [media[0], media[2], media[1]], mentions: f.mentioned.slice(0, 3) },
      };
    });
    expect(shown.tags).toEqual(["Ab", "zc", "\uffe0a", "\u{20000}b"]);
    expect(shown.media).toEqual(shown.expected.media);
    expect(shown.mentions).toEqual(shown.expected.mentions);
    expect(shown.votes).toEqual([2, 0, 1]);
  });
});

describe("a boost (R35)", () => {
  it("shows no quote of its own, and its original's in its reblog", async () => {
    const { h, f } = await fixture();
    const plain: Item = {
      kind: "boost",
      text: 10,
      wide: false,
      mentions: 0,
      tags: 0,
      media: 0,
      poll: 0,
      viewer: false,
    };
    const shown = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const own = build(sql, f, plain);
      const ofQuote = build(sql, f, { ...plain, kind: "boostOfQuote" });
      const target = build(sql, f, { ...plain, kind: "status" });
      // As a converted row may hold one.
      sql.exec(
        `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
				SELECT ?1, uri, id, account_id, 'accepted', ?3 FROM statuses WHERE id = ?2`,
        own,
        target,
        VIEWER_NOW,
      );
      return observedPresentation(state, f.viewer, [own, ofQuote], PAGE_CHUNKS).items.map((status) => ({
        quote: status.quote,
        reblogQuoted: (status.reblog?.quote as { quoted_status?: { id: string } } | null)?.quoted_status?.id ?? null,
      }));
    });
    expect(shown[0]).toEqual({ quote: null, reblogQuoted: null });
    expect(shown[1]!.quote).toBeNull();
    expect(shown[1]!.reblogQuoted).not.toBeNull();
  });

  it("shows no attachments, mentions, hashtags or poll of its own, and its original's in its reblog", async () => {
    const { h, f } = await fixture();
    const item: Item = { kind: "boost", text: 10, wide: false, mentions: 2, tags: 2, media: 2, poll: 2, viewer: true };
    const shown = await runInDurableObject(h.store, (_instance, state) => {
      const sql = state.storage.sql;
      const boost = build(sql, f, item);
      const present = () => observedPresentation(state, f.viewer, [boost], PAGE_CHUNKS).items[0]!;
      const before = present();
      const bound = () => boundsOf(state, f.viewer, [boost], 1).get(boost);
      const boundBefore = bound();
      // As a converted row may hold them.
      const author = sql.exec<{ a: string }>("SELECT account_id AS a FROM statuses WHERE id = ?", boost).one().a;
      sql.exec(
        `INSERT INTO media_attachments (id, account_id, status_id, position, type, url)
				VALUES (?, ?, ?, 0, 'image', 'https://remote.example/own.png')`,
        nextId(),
        author,
        boost,
      );
      sql.exec(
        `INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id)
				VALUES (?, ?, 0, 0, ?)`,
        boost,
        f.mentioned[0],
        author,
      );
      sql.exec("INSERT INTO status_tags (status_id, name, public) VALUES (?, 'own', 1)", boost);
      sql.exec(
        `INSERT INTO polls (status_id, options, tallies, multiple, votes_count, voters_count, expires_at)
				VALUES (?, '["a","b"]', '[0,0]', 0, 0, 0, ?)`,
        boost,
        new Date(NOW + 86_400_000).toISOString(),
      );
      return { before, after: present(), boundBefore, boundAfter: bound() };
    });
    expect(shown.after).toMatchObject({ media_attachments: [], mentions: [], tags: [], poll: null });
    expect(shown.after.reblog).toEqual(shown.before.reblog);
    expect(shown.before.reblog).toMatchObject({ media_attachments: [{}, {}], tags: [{}, {}] });
    expect(shown.after).toEqual(shown.before);
    expect(shown.boundAfter).toBe(shown.boundBefore);
  });
});

describe("the backstop (RES-3)", () => {
  it("reads a chunk past its cap again one status at a time, with the same answer", async () => {
    const { h, f } = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runInDurableObject(h.store, (_instance, state) => {
      const ids = Array.from({ length: 6 }, (_, i) =>
        build(state.storage.sql, f, {
          kind: i % 2 === 0 ? "boostOfQuote" : "status",
          text: 20_000,
          wide: true,
          mentions: 50,
          tags: 10,
          media: 4,
          poll: 10,
          viewer: true,
        }),
      );
      // As a missing term in R would make it.
      const cap = 256 * 1024;
      const low = observedPresentation(state, f.viewer, ids, { target: Infinity, cap });
      const whole = observedPresentation(state, f.viewer, ids, ids.length);
      const [abandoned, ...after] = low.segments;
      const rows = rowsOf(abandoned!.reads);
      return {
        ids,
        cap,
        same: JSON.stringify(low.items) === JSON.stringify(whole.items),
        abandoned: { ids: abandoned!.ids, heap: heap(rows) },
        last: rowHeapBytes(rows.at(-1)!),
        after: after.map((segment) => segment.ids),
      };
    });
    expect(result.same).toBe(true);
    expect(result.abandoned.ids).toEqual(result.ids);
    expect(result.abandoned.heap).toBeGreaterThan(result.cap);
    expect(result.abandoned.heap).toBeLessThanOrEqual(result.cap + result.last);
    expect(result.after).toEqual(result.ids.map((id) => [id]));
    expect(warn).toHaveBeenCalledWith({ event: "kopje.presenter.row-cap-exceeded", ids: result.ids });
  }, 120_000);
});

// Per window of 80, a chunk closes before the status that would pass PAGE_CHUNKS' target.
function packed(bounds: readonly number[]): number {
  return packedChunks(bounds).length;
}

function packedChunks(bounds: readonly number[]): number[][] {
  const chunks: number[][] = [];
  for (let start = 0; start < bounds.length; start += 80) {
    let sum = Infinity;
    for (const [i, r] of bounds.slice(start, start + 80).entries()) {
      if (sum + r > PAGE_CHUNKS.target) {
        chunks.push([]);
        sum = 0;
      }
      chunks.at(-1)!.push(start + i);
      sum += r;
    }
  }
  return chunks;
}

describe("query ceilings (RES-3)", () => {
  it("a context of 200 statuses reads its statuses in planned chunks", async () => {
    const { h, f } = await fixture();
    // The filter level's preparation pass reads text 4 statuses at a time (TEXT_CHUNK).
    await sql(h.store, "DELETE FROM filter_keywords");
    const counted = await countedContext(h.store, f, await sha256Hex(f.token));
    // One window of R per 80, each about 13 queries a chunk and three more.
    expect(counted.windows).toBe(3);
    expect(counted.chunks).toBe(packed(counted.bounds));
    expect(counted.queries).toBeLessThanOrEqual(65 + 3 * counted.chunks);
    console.info(`Context of 200: ${counted.chunks} chunks, ${counted.queries} queries`);
  }, 120_000);
});

describe("query ceilings of grouped notifications (RES-3)", () => {
  it("a page of 80 groups reads its statuses in planned chunks", async () => {
    const { h, f } = await fixture();
    await sql(h.store, "DELETE FROM filter_keywords");
    const tokenHash = await sha256Hex(f.token);
    const counted = await runInDurableObject(h.store, (_instance, state) => {
      const real = state.storage.sql;
      // A group's status is the owner's.
      for (let i = 0; i < 80; i++) {
        const id = nextId();
        real.exec(
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					VALUES (?, ?, ?, 'public', '<p>mine</p>', ?)`,
          id,
          `https://kopje.test/ap/o/${id}`,
          f.viewer,
          VIEWER_NOW,
        );
        real.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, status_id, created_at, group_key)
					VALUES (?, 'favourite', ?, ?, ?, ?)`,
          f.viewer,
          f.mentioned[i]!,
          id,
          VIEWER_NOW,
          `favourite-${id}`,
        );
      }
      const { sql: counting, reads } = recordingSql(real);
      const result = listGroupedNotifications.run(counting, {
        credential: { tokenHash, scope: "read:notifications", now: NOW },
        page: { limit: 80 },
        types: [],
        excludeTypes: [],
        groupedTypes: null,
        includeFiltered: false,
        expandAccounts: "partial_avatars",
        present: { origin: ORIGIN },
      } as never);
      let answer = result as Record<string, unknown>;
      while (answer.status === "ok" && "value" in answer) {
        answer = answer.value as Record<string, unknown>;
      }
      return {
        groups: (answer.notification_groups as unknown[]).length,
        queries: reads.filter(
          (query) =>
            query === statusRowBoundSql() ||
            Object.entries(hydrateQueries()).some(
              ([name, columns]) =>
                !["accounts", "cachedImages", "featureApprovals"].includes(name) && query.includes(selectSql(columns)),
            ),
        ).length,
        ...planCounts(reads),
      };
    });
    expect(counted.groups).toBe(80);
    // LARGE_ITEM_CHUNKS: a chunk of one would read each status apart, about 9 queries each.
    expect(counted.windows).toBe(1);
    expect(counted.chunks).toBe(1);
    expect(counted.queries).toBeLessThanOrEqual(12);
  }, 120_000);
});

async function countedContext(store: StoreStub, f: Fixture, tokenHash: string) {
  return runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    const root = build(sql, f, {
      kind: "status",
      text: 100,
      wide: false,
      mentions: 1,
      tags: 1,
      media: 0,
      poll: 0,
      viewer: false,
    });
    const replies: string[] = [];
    for (let i = 0; i < 200; i++) {
      const reply = build(sql, f, {
        kind: "status",
        text: 500,
        wide: false,
        mentions: 1,
        tags: 1,
        media: 0,
        poll: 0,
        viewer: false,
      });
      sql.exec("UPDATE statuses SET in_reply_to_id = ?, in_reply_to_uri = 'r' WHERE id = ?", root, reply);
      replies.push(reply);
    }
    const { sql: counting, reads } = recordingSql(state.storage.sql);
    statusContext.run(counting, {
      credential: { tokenHash, scope: "read:statuses", now: NOW },
      id: root,
      present: { origin: ORIGIN },
      now: NOW,
    } as never);
    const bounds = boundsOf(state, f.viewer, replies, 1);
    return { queries: reads.length, ...planCounts(reads), bounds: replies.map((id) => bounds.get(id)!) };
  });
}

describe("stale statistics (RES-7)", () => {
  // R names its CTEs t, x and k, which no scan of a table may hide behind.
  const presentationAliases = (query: string): string[] =>
    query.includes("filter_keywords k")
      ? ["k"]
      : [
          "s",
          "b",
          "w",
          "o",
          "a",
          "au",
          "m",
          // status-rows.ts MEDIA_COLUMN_MAP remote.
          "md",
          // status-rows.ts STATUS_FROM, statusesOfSql.
          "ap",
          "y",
          "v",
          "p",
          "fs",
          "ms",
          // accounts.ts movedOf.
          "ml",
          // audience.ts.
          "pa",
          "pc",
          "pda",
          "pha",
          "pn",
          ...(query.includes("media_attachments x") ? ["x"] : []),
          ...(query.includes("statuses t ") ? ["t"] : []),
        ];

  // ps and pv are also CTE names in the same statements.
  function expectVisibilityLookups(query: string, plan: readonly string[]): void {
    for (const [named, search] of [
      ["main.accounts pa ", "SEARCH pa USING INDEX accounts_deleted (id=?)"],
      ["main.accounts ps ", "SEARCH ps USING INDEX accounts_suspended (id=?)"],
      ["main.accounts pv ", "SEARCH pv USING INDEX sqlite_autoindex_accounts_1 (id=?)"],
    ] as const) {
      if (query.includes(named)) {
        expect(plan, `${query}\n${plan.join("\n")}`).toContain(search);
      }
    }
  }

  function plannedPresentation(state: DurableObjectState, viewer: string, ids: readonly string[]) {
    const plans: PlannedStatement[] = [];
    const db = new Db(plannedSql(state.storage.sql, /./, plans));
    const options = { origin: ORIGIN, viewer: { accountId: viewer, now: VIEWER_NOW } };
    const visible = ids as VisibleStatusId[];
    const { items } = presentStatusesWithin(
      db,
      presentation(db, visible, options),
      visible,
      Infinity,
      true,
      PAGE_CHUNKS,
    );
    return { items, plans };
  }

  // The one statement the arms replace is an OR the planner may only scan.
  it("reads the rows the OR of the statuses and their visible originals read", async () => {
    const h = await community(["alice"]);
    const viewer = h.users.alice.id;
    const pool = await runInDurableObject(h.store, (_instance, state) => {
      const real = state.storage.sql;
      const authors = [nextId(), nextId()];
      for (const [i, author] of authors.entries()) {
        real.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, 'remote.example')",
          author,
          `https://remote.example/users/a${i}`,
          `a${i}`,
        );
      }
      real.exec(
        "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
        viewer,
        authors[0]!,
      );
      const ids: string[] = [];
      for (const [i, visibility] of ["public", "private", "direct", "unlisted"].entries()) {
        for (const author of authors) {
          const original = nextId();
          real.exec(
            `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
						VALUES (?, ?, ?, ?, '<p>o</p>', ?)`,
            original,
            `https://remote.example/objects/${original}`,
            author,
            visibility,
            VIEWER_NOW,
          );
          ids.push(original);
          for (let boost = 0; boost <= i % 2; boost++) {
            const id = nextId();
            real.exec(
              `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
							VALUES (?, ?, ?, ?, 'public', ?)`,
              id,
              `https://remote.example/announces/${id}`,
              authors[(boost + 1) % 2]!,
              original,
              VIEWER_NOW,
            );
            ids.push(id);
          }
        }
      }
      return ids;
    });
    const oracle = `SELECT s.id FROM ${STATUS_FROM}
			WHERE s.id IN (SELECT value FROM json_each(?1))
			OR (s.id IN (SELECT reblog_of_id FROM statuses WHERE id IN (SELECT value FROM json_each(?1)) AND reblog_of_id IS NOT NULL)
				AND ${visibleSql("s", "?2")})`;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom(...pool), { minLength: 1, maxLength: 24 }), async (ids) => {
        const { read, expected } = await runInDurableObject(h.store, (_instance, state) => {
          const reads: Read[] = [];
          const observed = {
            exec: (query: string, ...params: SqlStorageValue[]) => {
              const read: Read = { query, params, rows: [] };
              reads.push(read);
              return watchedCursor(
                state.storage.sql.exec(query, ...params),
                () => {},
                (rows) => read.rows.push(...rows),
              );
            },
          } as unknown as SqlStorage;
          const db = new Db(observed);
          const options = { origin: ORIGIN, viewer: { accountId: viewer, now: VIEWER_NOW } };
          const visible = ids as VisibleStatusId[];
          presentStatusesWithin(db, presentation(db, visible, options), visible, Infinity, true, ids.length);
          const graph = reads.filter((r) => r.query.includes("b.reblog_of_id AS value"));
          expect(graph).toHaveLength(1);
          const [json, account] = graph[0]!.params;
          return {
            read: graph[0]!.rows.map((row) => row.id as string),
            expected: state.storage.sql
              .exec<{ id: string }>(oracle, json!, account!)
              .toArray()
              .map((row) => row.id),
          };
        });
        expect(read.toSorted()).toEqual(expected.toSorted());
      }),
      runs(50),
    );
  }, 120_000);

  it("seeks authors and polls by key, statistics taken with one author and one poll", async () => {
    const h = await community(["alice"]);
    const viewer = h.users.alice.id;
    const f: Fixture = { viewer, token: h.users.alice.token, mentioned: [], filter: nextId(), locals: [viewer] };
    await sql(
      h.store,
      "INSERT INTO filters (id, account_id, title, context, action) VALUES (?, ?, 'f', '[\"public\"]', 'warn')",
      f.filter,
      viewer,
    );
    const base: Item = {
      kind: "boostOfQuote",
      text: 10,
      wide: false,
      mentions: 0,
      tags: 0,
      media: 0,
      poll: 2,
      viewer: true,
    };
    const ids = await runInDurableObject(h.store, (_instance, state) => [build(state.storage.sql, f, base)]);
    await sql(
      h.store,
      "DELETE FROM polls WHERE status_id <> (SELECT reblog_of_id FROM statuses WHERE id = ?)",
      ids[0]!,
    );
    expect(await sql(h.store, "SELECT count(*) AS n FROM polls")).toEqual([{ n: 1 }]);
    expect(await sql(h.store, "SELECT count(*) AS n FROM accounts WHERE id <> ?", viewer)).toEqual([{ n: 1 }]);
    const { before, after } = await staleStatistics(h, {
      capture: () => runInDurableObject(h.store, (_instance, state) => plannedPresentation(state, viewer, ids)),
      grow: async () => {
        await remoteAccounts(h, 100, 200);
        await sql(
          h.store,
          `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					SELECT CAST(CAST(id AS INTEGER) + 100000000000000000 AS TEXT), uri || '/s', id, 'public', '', ?1 FROM accounts
					WHERE domain LIKE 'd%.example'`,
          VIEWER_NOW,
        );
        await sql(
          h.store,
          `INSERT INTO polls (status_id, options, tallies) SELECT id, '["a","b"]', '[0,0]' FROM statuses WHERE uri LIKE '%/s'`,
        );
      },
    });
    expect(after.items).toEqual(before.items);
    const bound = after.plans.find((p) => p.query === statusRowBoundSql())!.plan;
    expect(bound).toContain("SEARCH a USING INDEX sqlite_autoindex_accounts_1 (id=?)");
    expect(
      bound.filter((detail) => /^SEARCH p USING INDEX sqlite_autoindex_polls_1 \(status_id=\?\)$/.test(detail)),
    ).not.toHaveLength(0);
    for (const p of after.plans.filter((p) => p.query.includes("b.reblog_of_id AS value"))) {
      expect(
        p.plan.filter((detail) =>
          /^SEARCH au USING (COVERING )?INDEX sqlite_autoindex_accounts_1 \(id=\?\)$/.test(detail),
        ),
      ).toHaveLength(1);
    }
    for (const [i, { query, plan, rows }] of after.plans.entries()) {
      expect(scansOf(plan, presentationAliases(query)), `${query}\n${plan.join("\n")}`).toEqual([]);
      expectVisibilityLookups(query, plan);
      expect(rows - before.plans[i]!.rows, `${query}\n${plan.join("\n")}`).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  // MEDIA_COLUMN_MAP remote says whether an attachment's URLs are remote.
  it("seeks each attachment's account by key after the accounts and media outgrow the statistics", async () => {
    const h = await community(["alice"]);
    const viewer = h.users.alice.id;
    const f: Fixture = { viewer, token: h.users.alice.token, mentioned: [], filter: nextId(), locals: [viewer] };
    await sql(
      h.store,
      "INSERT INTO filters (id, account_id, title, context, action) VALUES (?, ?, 'f', '[\"public\"]', 'warn')",
      f.filter,
      viewer,
    );
    const base: Item = {
      kind: "boostOfQuote",
      text: 10,
      wide: false,
      mentions: 0,
      tags: 0,
      media: MAX_STATUS_MEDIA,
      poll: 0,
      viewer: true,
    };
    const ids = await runInDurableObject(h.store, (_instance, state) => [build(state.storage.sql, f, base)]);
    expect(await sql(h.store, "SELECT count(*) AS n FROM media_attachments")).not.toEqual([{ n: 0 }]);
    const { before, after } = await staleStatistics(h, {
      capture: () => runInDurableObject(h.store, (_instance, state) => plannedPresentation(state, viewer, ids)),
      grow: async () => {
        await remoteAccounts(h, 100, 200);
        await sql(
          h.store,
          `INSERT INTO media_attachments (id, account_id, type, url)
					SELECT CAST(CAST(id AS INTEGER) + 200000000000000000 AS TEXT), id, 'image', uri || '/m' FROM accounts
					WHERE domain LIKE 'd%.example'`,
        );
      },
    });
    expect(after.items).toEqual(before.items);
    const media = after.plans.filter((p) => p.query.includes("m.blurhash AS blurhash"));
    expect(media).not.toHaveLength(0);
    const bound = after.plans.find((p) => p.query === statusRowBoundSql())!;
    for (const { query, plan } of [...media, bound]) {
      expect(plan, `${query}\n${plan.join("\n")}`).toContain(
        "SEARCH md USING INDEX sqlite_autoindex_accounts_1 (id=?)",
      );
    }
    for (const [i, { query, plan, rows }] of after.plans.entries()) {
      expect(scansOf(plan, presentationAliases(query)), `${query}\n${plan.join("\n")}`).toEqual([]);
      expect(rows - before.plans[i]!.rows, `${query}\n${plan.join("\n")}`).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  // Migration 0064_status_applications.
  it("seeks each status's app by key after the apps outgrow the statistics", async () => {
    const { h, f } = await fixture({ apps: true });
    const local = { ...TINY, local: true, originalLocal: true, quotedLocal: true };
    const kinds = ["status", "quote", "boost", "boostOfQuote"] as const;
    const ids = await runInDurableObject(h.store, (_instance, state) =>
      kinds.map((kind) => build(state.storage.sql, f, { ...local, kind })),
    );
    expect(await sql(h.store, "SELECT count(*) AS n FROM oauth_clients")).toEqual([{ n: 2 }]);
    const { before, after } = await staleStatistics(h, {
      capture: () => runInDurableObject(h.store, (_instance, state) => plannedPresentation(state, f.viewer, ids)),
      grow: () =>
        sql(
          h.store,
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
					INSERT INTO oauth_clients (id, secret, name, redirect_uris) SELECT 'grown-' || i, 's', 'g', 'urn:x' FROM n`,
        ),
    });
    expect(after.items).toEqual(before.items);
    expect(after.items.map((item) => (item.reblog ?? item).application)).toEqual(kinds.map(() => null));
    const reading = after.plans.filter((p) => p.query.includes("oauth_clients ap"));
    expect(reading.map((p) => p.query === statusRowBoundSql())).toContain(true);
    expect(reading.length).toBeGreaterThan(1);
    for (const { query, plan } of reading) {
      const occurrences = query.split("oauth_clients ap").length - 1;
      const lookups = plan.filter((detail) =>
        /^SEARCH ap USING INDEX sqlite_autoindex_oauth_clients_1 \(id=\?\)( LEFT-JOIN)?$/.test(detail),
      );
      expect(lookups, `${query}\n${plan.join("\n")}`).toHaveLength(occurrences);
      expect(scansOf(plan, ["ap"]), `${query}\n${plan.join("\n")}`).toEqual([]);
    }
    for (const [i, { query, plan, rows }] of after.plans.entries()) {
      expect(rows - before.plans[i]!.rows, `${query}\n${plan.join("\n")}`).toBeLessThanOrEqual(0);
    }
  }, 60_000);

  // local_accounts is operator-sized.
  it("seeks the OAuth admin's accounts by key after the Store grows past its statistics", async () => {
    const { h, f } = await fixture({ admin: true });
    const ids = await runInDurableObject(h.store, (_instance, state) => [
      build(state.storage.sql, f, { ...TINY, local: true }),
      build(state.storage.sql, f, TINY),
    ]);
    const { before, after } = await staleStatistics(h, {
      capture: () => runInDurableObject(h.store, (_instance, state) => plannedPresentation(state, f.viewer, ids)),
      grow: () => remoteAccounts(h, 100, 200),
    });
    expect(after.items).toEqual(before.items);
    const lookups = after.plans.filter((p) => p.query.includes(selectSql(LOCAL_EMAIL_COLUMNS)));
    expect(lookups).toHaveLength(1);
    const bound = after.plans.find((p) => p.query === statusRowBoundSql())!;
    for (const { query, plan } of [...lookups, bound]) {
      expect(plan, `${query}\n${plan.join("\n")}`).toContain("SCAN l");
      expect(plan, `${query}\n${plan.join("\n")}`).toContain("SEARCH a USING INDEX sqlite_autoindex_accounts_1 (id=?)");
      expect(scansOf(plan, ["a", "i"]), `${query}\n${plan.join("\n")}`).toEqual([]);
    }
    for (const [i, { query, plan, rows }] of after.plans.entries()) {
      expect(rows - before.plans[i]!.rows, `${query}\n${plan.join("\n")}`).toBeLessThanOrEqual(ids.length);
    }
  }, 120_000);

  it("reads statuses, media, votes and filters by key after the Store grows past its statistics", async () => {
    const { h, f } = await fixture();
    const base: Item = { kind: "status", text: 300, wide: true, mentions: 3, tags: 5, media: 2, poll: 3, viewer: true };
    // 16 statuses pass the filter text level's allowance, so its preparation pass runs too.
    const kinds = ["status", "quote", "boost", "boostOfQuote"] as const;
    const moves = [{ moved: "remote" }, { moved: "local" }, {}, {}] as const;
    const ids = await runInDurableObject(h.store, (_instance, state) =>
      kinds.flatMap((kind) => moves.map((moved) => build(state.storage.sql, f, { ...base, kind, ...moved }))),
    );
    const other = await seedAccount(h.store, { username: "bob", email: "bob@example.com" });
    const { before, after } = await staleStatistics(h, {
      capture: () => runInDurableObject(h.store, (_instance, state) => plannedPresentation(state, f.viewer, ids)),
      grow: async () => {
        await runInDurableObject(h.store, (_instance, state) => {
          const real = state.storage.sql;
          for (let i = 0; i < 400; i++) {
            build(real, f, { ...base, viewer: false, kind: kinds[i % 4]! });
          }
          real.exec(
            `INSERT INTO poll_votes (poll_id, account_id, choice, generation, created_at)
						SELECT p.status_id, a.id, 0, 0, ?1 FROM polls p CROSS JOIN accounts a
						WHERE p.status_id IN (SELECT value FROM json_each(?2)) AND a.domain IS NOT NULL AND a.id <> ?3`,
            VIEWER_NOW,
            JSON.stringify(ids),
            f.viewer,
          );
          real.exec(
            `UPDATE polls SET generation = 1 WHERE status_id IN (SELECT poll_id FROM poll_votes WHERE account_id = ?1)`,
            f.viewer,
          );
          real.exec(
            `INSERT INTO poll_votes (poll_id, account_id, choice, generation, created_at)
						SELECT poll_id, account_id, choice, 1, created_at FROM poll_votes WHERE account_id = ?1`,
            f.viewer,
          );
          for (let i = 0; i < 200; i++) {
            const filter = nextId();
            real.exec(
              "INSERT INTO filters (id, account_id, title, context, action) VALUES (?, ?, 'f', '[\"public\"]', 'warn')",
              filter,
              other,
            );
            for (let k = 0; k < 5; k++) {
              real.exec(
                "INSERT INTO filter_keywords (id, filter_id, keyword, whole_word) VALUES (?, ?, 'other', 0)",
                nextId(),
                filter,
              );
            }
            real.exec(
              `INSERT INTO filter_statuses (id, filter_id, status_id)
							SELECT ?1, ?2, id FROM statuses ORDER BY id DESC LIMIT 1`,
              nextId(),
              filter,
            );
          }
        });
      },
    });
    expect(after.items).toEqual(before.items);
    expect(after.plans.map((p) => p.query)).toEqual(before.plans.map((p) => p.query));
    for (const [i, { query, plan, rows }] of after.plans.entries()) {
      expect(scansOf(plan, presentationAliases(query)), `${query}\n${plan.join("\n")}`).toEqual([]);
      expectVisibilityLookups(query, plan);
      // At most the entry past a range, where one now follows it.
      expect(rows - before.plans[i]!.rows, `${query}\n${plan.join("\n")}`).toBeLessThanOrEqual(ids.length);
    }
    const graph = after.plans.filter((p) => p.query.includes("b.reblog_of_id AS value"));
    const bounds = await runInDurableObject(h.store, (_instance, state) => boundsOf(state, f.viewer, ids, 1));
    const chunks = packed(ids.map((id) => bounds.get(id)!));
    expect(graph).toHaveLength(1 + chunks);
    for (const { plan } of graph) {
      expect(plan).toContain("SEARCH b USING INDEX sqlite_autoindex_statuses_1 (id=?)");
      expect(plan).toContain("SEARCH s USING INDEX sqlite_autoindex_statuses_1 (id=?)");
    }
    const bound = after.plans.find((p) => p.query === statusRowBoundSql())!.plan;
    expect(bound).toContain("SEARCH b USING INDEX sqlite_autoindex_statuses_1 (id=?)");
    expect(bound).toContain("SEARCH w USING INDEX sqlite_autoindex_statuses_1 (id=?)");
    expect(bound).toContain("SEARCH m USING INDEX sqlite_autoindex_accounts_1 (id=?)");
    const moved = after.plans.filter((p) => p.query.includes(selectSql(MOVED_ACCOUNT_COLUMNS.columns)));
    // One read of the moved-to accounts a chunk that holds a moved author.
    const movedChunks = packedChunks(ids.map((id) => bounds.get(id)!)).filter((chunk) =>
      chunk.some((i) => i % moves.length < 2),
    );
    expect(movedChunks.length).toBeGreaterThan(0);
    expect(moved).toHaveLength(movedChunks.length);
    for (const { plan } of moved) {
      expect(plan).toContain("SEARCH m USING INDEX sqlite_autoindex_accounts_1 (id=?)");
    }
    expect(bound).toContain("SEARCH m USING INDEX sqlite_autoindex_media_attachments_1 (id=?)");
    expect(bound).toContain(
      "SEARCH v USING COVERING INDEX sqlite_autoindex_poll_votes_1 (poll_id=? AND generation=? AND account_id=?)",
    );
  }, 120_000);
});

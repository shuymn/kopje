import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { completeItemChecks } from "../src/domain/collection-checks";
import { receiveActivity, runInboundJobs } from "../src/domain/inbox";
import { SWEEP_BATCH } from "../src/domain/remote-actors";
import {
  canRetract,
  isDeleted,
  MAX_RETRACTIONS_PER_ACTOR,
  recordDeletedObject,
  RETRACTION_TTL_MS,
  retract,
  retractEdge,
} from "../src/domain/retractions";
import type { StoreStub } from "../src/platform/store-client";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { LOCAL } from "./inbox-helpers";
import {
  type PlannedStatement,
  plannedRun,
  plannedSql,
  type SqlRow,
  staleStatistics,
  watchedCursor,
} from "./read-helpers";

// The reads of inbound_retractions under statistics older than its growth (RES-4's per-actor cap, RES-7; #1787): the
// cap's count reads only the counted actor's live entries, at most MAX_RETRACTIONS_PER_ACTOR, and every other
// statement on the table reads by its key, as many rows as it did on a small table.

const ACTOR = "https://a.example/users/a";
const OTHER = "https://b.example/users/b";
const LIVE = NOW + RETRACTION_TTL_MS;

// `count` retractions by `actor` of the ids `<actor>/<tag>/<from + i>`, expiring at `expires`.
async function seed(store: StoreStub, actor: string, tag: string, from: number, count: number, expires: number) {
  await sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT ?3 UNION ALL SELECT i + 1 FROM n WHERE i < ?3 + ?4 - 1)
		INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
		SELECT ?1, ?1 || '/' || ?2 || '/' || i, ?5 FROM n WHERE ?4 > 0`,
    actor,
    tag,
    from,
    count,
    expires,
  );
}

const live = async (store: StoreStub, actor: string) =>
  (
    await sql<{ n: number }>(
      store,
      "SELECT count(*) AS n FROM inbound_retractions WHERE actor_uri = ? AND expires_at > ?",
      actor,
      NOW,
    )
  )[0]!.n;

type Traced = { query: string; plan: string[]; rows: number; returned: SqlRow[] };

// Runs `fn` on a Db whose statements on inbound_retractions are each recorded with their plan (taken before they run),
// the rows they read and the rows they returned.
async function traced<T>(store: StoreStub, fn: (db: Db) => T): Promise<{ result: T; statements: Traced[] }> {
  return runInDurableObject(store, (_instance, state) => {
    const real = state.storage.sql;
    const statements: Traced[] = [];
    const tracing = {
      exec: (query: string, ...params: SqlStorageValue[]) => {
        if (!query.includes("inbound_retractions")) {
          return real.exec(query, ...params);
        }
        const plan = real
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
          .toArray()
          .map((row) => row.detail);
        const cursor = real.exec<SqlRow>(query, ...params);
        const entry: Traced = { query, plan, rows: 0, returned: [] };
        statements.push(entry);
        return watchedCursor(
          cursor,
          () => (entry.rows = cursor.rowsRead),
          (rows) => (entry.returned = rows),
        );
      },
    } as unknown as SqlStorage;
    const db = new Db(tracing, (inner) => state.storage.transactionSync(inner));
    return { result: state.storage.transactionSync(() => fn(db)), statements };
  });
}

// The cap's count among `statements`: its plan's details on inbound_retractions, the rows it read and the count.
function countOf(statements: readonly Traced[]) {
  const counts = statements.filter((s) => s.query.includes("count(*)"));
  expect(counts).toHaveLength(1);
  const [count] = counts;
  return {
    plan: count!.plan.filter((detail) => detail.includes("inbound_retractions")),
    rows: count!.rows,
    n: count!.returned[0]?.n,
  };
}

const RANGE = [
  "SEARCH inbound_retractions USING COVERING INDEX inbound_retractions_actor_expires (actor_uri=? AND expires_at>?)",
];
const KEY = ["SEARCH inbound_retractions USING PRIMARY KEY (actor_uri=? AND target_uri=?)"];

describe("the retraction cap's count (#1787)", () => {
  it("reads only the actor's live range, the statistics taken over 200 rows of that actor alone", async () => {
    const store = await migratedStore();
    await seed(store, ACTOR, "early", 0, 200, LIVE);
    const fresh = `${ACTOR}/statuses/fresh`;
    const capture = () => traced(store, (db) => canRetract(db, ACTOR, [fresh], NOW));
    const { before, after } = await staleStatistics(
      { store },
      {
        capture,
        grow: async () => {
          await seed(store, OTHER, "other", 0, 100_000, LIVE);
          await seed(store, ACTOR, "late", 0, 4_800, LIVE);
          // Expired, not swept yet: outside the live range the count reads.
          await seed(store, ACTOR, "expired", 0, 1_000, NOW - 1);
        },
      },
    );
    expect(await live(store, ACTOR)).toBe(5_000);
    expect(await live(store, OTHER)).toBe(100_000);
    // The statistics are those of the small table: one actor, 200 rows.
    expect(await sql(store, "SELECT stat FROM sqlite_stat1 WHERE idx = 'inbound_retractions'")).toEqual([
      { stat: "200 200 1" },
    ]);
    const phases = [
      ["before", before, 200],
      ["after", after, 5_000],
    ] as const;
    for (const [phase, run, n] of phases) {
      expect([phase, run.result, countOf(run.statements).n]).toEqual([phase, true, n]);
      // The live range and the read that finds its end.
      expect(countOf(run.statements).rows, phase).toBeLessThanOrEqual(n + 1);
    }
    for (const [phase, run] of phases) {
      expect([phase, countOf(run.statements).plan]).toEqual([phase, RANGE]);
      const probe = run.statements.find((s) => s.query.includes("target_uri = ?"));
      expect([phase, probe?.plan, probe!.rows]).toEqual([phase, KEY, 0]);
    }
  }, 60_000);

  it("reads at most MAX_RETRACTIONS_PER_ACTOR entries at the cap and past it, deciding as the whole count", async () => {
    const store = await migratedStore();
    await seed(store, ACTOR, "early", 0, 200, LIVE);
    await sql(store, "ANALYZE");
    await seed(store, OTHER, "other", 0, 100_000, LIVE);
    await seed(store, ACTOR, "late", 0, MAX_RETRACTIONS_PER_ACTOR - 200 - 2, LIVE);
    await seed(store, ACTOR, "expired", 0, 1_000, NOW - 1);
    const one = [`${ACTOR}/statuses/one`];
    const two = [...one, `${ACTOR}/statuses/two`];
    // From MAX_RETRACTIONS_PER_ACTOR - 2 live entries to 5,000 past the cap (as an import may hold): one row more each
    // step around the cap, then the rest at once.
    let next = 0;
    const seen: unknown[] = [];
    for (const add of [0, 1, 1, 1, 1, 4_998]) {
      await seed(store, ACTOR, "more", next, add, LIVE);
      next += add;
      const whole = await live(store, ACTOR);
      for (const targets of [one, two]) {
        const run = await traced(store, (db) => canRetract(db, ACTOR, targets, NOW));
        const count = countOf(run.statements);
        // As main's count, which read every live entry: the decision of the whole count.
        expect([whole, targets.length, run.result]).toEqual([
          whole,
          targets.length,
          whole + targets.length <= MAX_RETRACTIONS_PER_ACTOR,
        ]);
        expect([whole, count.n]).toEqual([whole, Math.min(whole, MAX_RETRACTIONS_PER_ACTOR)]);
        expect(count.rows, `${whole}`).toBeLessThanOrEqual(MAX_RETRACTIONS_PER_ACTOR);
        expect([whole, count.plan]).toEqual([whole, RANGE]);
        seen.push([whole, targets.length, run.result]);
      }
    }
    // The steps crossed the cap: refused with room for one, then for none, then at 5,000 past it.
    expect(seen).toEqual([
      [MAX_RETRACTIONS_PER_ACTOR - 2, 1, true],
      [MAX_RETRACTIONS_PER_ACTOR - 2, 2, true],
      [MAX_RETRACTIONS_PER_ACTOR - 1, 1, true],
      [MAX_RETRACTIONS_PER_ACTOR - 1, 2, false],
      [MAX_RETRACTIONS_PER_ACTOR, 1, false],
      [MAX_RETRACTIONS_PER_ACTOR, 2, false],
      [MAX_RETRACTIONS_PER_ACTOR + 1, 1, false],
      [MAX_RETRACTIONS_PER_ACTOR + 1, 2, false],
      [MAX_RETRACTIONS_PER_ACTOR + 2, 1, false],
      [MAX_RETRACTIONS_PER_ACTOR + 2, 2, false],
      [MAX_RETRACTIONS_PER_ACTOR + 5_000, 1, false],
      [MAX_RETRACTIONS_PER_ACTOR + 5_000, 2, false],
    ]);
  }, 60_000);

  it("keeps every other statement on inbound_retractions on its key, as many rows as on the small table", async () => {
    const store = await migratedStore();
    await seed(store, ACTOR, "early", 0, 200, LIVE);
    // As many expired rows as one sweep removes, in each phase.
    await seed(store, ACTOR, "expired-before", 0, SWEEP_BATCH, NOW - 1);
    const edge = { table: "follows", id: "1" } as const;
    // Each reader and writer of the table but the count, on ids of its phase: the probes (isDeleted's two, the edge's),
    // the writes (retract's insert, recordDeletedObject's, retractEdge's), the sweep (runInboundJobs) and the collection
    // check's join (completeItemChecks, planned before it runs).
    const capture = async (phase: string) => {
      const target = `${ACTOR}/statuses/${phase}`;
      const probes = await traced(store, (db) => {
        isDeleted(db, ACTOR, target, NOW);
        canRetract(db, ACTOR, [], NOW, edge);
        retract(db, ACTOR, target, NOW);
        recordDeletedObject(db, target, NOW);
        retractEdge(db, ACTOR, edge, NOW);
        return null;
      });
      const sweep = await plannedRun({ store }, /inbound_retractions/, runInboundJobs, { now: NOW }, true);
      const check = await plannedRun(
        { store },
        /inbound_retractions/,
        completeItemChecks,
        { now: NOW, results: [{ item: "1", token: "t", outcome: "match" }] },
        true,
      );
      return [...probes.statements, ...sweep.plans, ...check.plans]
        .filter(({ query }) => !query.startsWith("SELECT count(*)"))
        .map(({ query, plan, rows }) => ({
          query: query.replace(/\s+/g, " ").slice(0, 40),
          // Its reads of inbound_retractions (r in the collection check).
          plan: plan.filter((detail) => /^(SEARCH|SCAN) (inbound_retractions|r) /.test(detail)),
          rows,
        }));
    };
    const { before, after } = await staleStatistics(
      { store },
      {
        capture,
        grow: async () => {
          await seed(store, OTHER, "other", 0, 100_000, LIVE);
          await seed(store, ACTOR, "late", 0, 4_800, LIVE);
          await seed(store, ACTOR, "expired-after", 0, SWEEP_BATCH, NOW - 1);
        },
      },
    );
    expect(await live(store, OTHER)).toBe(100_000);
    // Each phase's sweep removed its expired rows.
    expect(await sql(store, "SELECT count(*) AS n FROM inbound_retractions WHERE expires_at <= ?", NOW)).toEqual([
      { n: 0 },
    ]);
    const walk = "SEARCH inbound_retractions USING COVERING INDEX inbound_retractions_expires (expires_at<?)";
    expect(before.map(({ plan, rows }) => ({ plan, rows }))).toEqual([
      // isDeleted: the actor's retraction, then any actor's.
      { plan: KEY, rows: 0 },
      { plan: KEY, rows: 0 },
      // The edge's probe, its uri read from the edge's row.
      { plan: KEY, rows: 1 },
      // retract: its probe, then its insert; recordDeletedObject's insert; retractEdge's insert, from the edge's row.
      { plan: KEY, rows: 0 },
      { plan: [], rows: 0 },
      { plan: [], rows: 0 },
      { plan: [], rows: 1 },
      // The sweep: one row a statement, the oldest by the expiry walk, deleted by its key (#1793).
      ...Array.from({ length: SWEEP_BATCH }, () => ({ plan: [...KEY, walk], rows: 2 })),
      // The collection check's join, by the member's uri and the candidate.
      { plan: ["SEARCH r USING PRIMARY KEY (actor_uri=? AND target_uri=?)"], rows: 0 },
    ]);
    expect(after).toEqual(before);
  }, 60_000);
});

// The sweep of expired retractions (#1793, RES-4, RES-7), through both of its callers: a job round and a receive.
// Each statement the sweep runs on inbound_retractions, with its plan and the rows it read: in a job round, which
// runs no job in these Stores, every statement that names the table; in a receive, whose handler reads the table too,
// every DELETE of it, in any spelling and spacing. The key of each row in its stored bytes (typeof and hex, never
// decoded); main's statement, run first in a transaction rolled back, as the baseline of the rows removed.

const ON_RETRACTIONS: Record<Caller, RegExp> = {
  jobs: /\binbound_retractions\b/i,
  receive: /^\s*DELETE\s+FROM\s+inbound_retractions\b/i,
};
const WALK = "SEARCH inbound_retractions USING COVERING INDEX inbound_retractions_expires (expires_at<?)";
const KEY_SQL = "typeof(actor_uri) || ':' || hex(actor_uri) || ' ' || typeof(target_uri) || ':' || hex(target_uri)";
// Main's statement before #1793, literally, returning the keys it removes.
const MAIN_SWEEP = `DELETE FROM inbound_retractions WHERE (actor_uri, target_uri) IN
			(SELECT actor_uri, target_uri FROM inbound_retractions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)
		RETURNING ${KEY_SQL} AS key`;

class Rollback extends Error {}

type Caller = "jobs" | "receive";

// The key of a row of ASCII (or NUL) text, as KEY_SQL spells a stored one.
const hex = (text: string) =>
  [...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");
const keyOf = (actor: string, target: string) => `text:${hex(actor)} text:${hex(target)}`;

// Runs one sweep through `caller` at NOW, after main's statement in a transaction rolled back.
async function swept(store: StoreStub, caller: Caller) {
  return runInDurableObject(store, (_instance, state) => {
    const real = state.storage.sql;
    const number = (query: string) => real.exec<{ n: number }>(query).one().n;
    const expired = () =>
      new Set(
        real
          .exec<{ key: string }>(`SELECT ${KEY_SQL} AS key FROM inbound_retractions WHERE expires_at <= ?`, NOW)
          .toArray()
          .map((row) => row.key),
      );
    const before = expired();
    const total = number("SELECT count(*) AS n FROM inbound_retractions");
    let main: string[] = [];
    try {
      state.storage.transactionSync(() => {
        main = real
          .exec<{ key: string }>(MAIN_SWEEP, NOW, SWEEP_BATCH)
          .toArray()
          .map((row) => row.key);
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) {
        throw error;
      }
    }
    // Measured from after the rollback, which does not reduce total_changes().
    const from = number("SELECT total_changes() AS n");
    const plans: PlannedStatement[] = [];
    const db = plannedSql(real, ON_RETRACTIONS[caller], plans);
    const nested = <T>(fn: () => T) => state.storage.transactionSync(fn);
    state.storage.transactionSync(() =>
      caller === "jobs"
        ? runInboundJobs.run(db, { now: NOW }, nested)
        : receiveActivity.run(
            db,
            {
              now: NOW,
              storeNow: NOW,
              origin: LOCAL,
              actorUri: "https://sender.example/users/s",
              actor: null,
              actorRevision: null,
              activity: { type: "Like", id: "https://sender.example/likes/1", object: "https://sender.example/o/1" },
            },
            nested,
          ),
    );
    const written = number("SELECT total_changes() AS n") - from;
    const after = expired();
    return {
      removed: [...before].filter((key) => !after.has(key)).toSorted(),
      main: main.toSorted(),
      deleted: total - number("SELECT count(*) AS n FROM inbound_retractions"),
      written,
      statements: plans.map(({ plan, rows }) => ({
        plan: plan.filter((detail) => /^(SEARCH|SCAN) inbound_retractions /.test(detail)),
        sorted: plan.some((detail) => detail.includes("TEMP B-TREE")),
        rows,
      })),
    };
  });
}

// `count` retractions by `actor` (its `<actor>/<tag>/<i>`), or, with `actors`, one each by `count` actors
// (`https://g<i>.example/users/g`), expiring at `expires` less `step` * i.
async function grow(
  store: StoreStub,
  { count, expires, step = 0, actors = false }: { count: number; expires: number; step?: number; actors?: boolean },
) {
  await sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
		SELECT a, a || '/grown/' || i, ?2 - ?3 * i
		FROM (SELECT i, CASE WHEN ?4 THEN 'https://g' || i || '.example/users/g' ELSE ?5 END AS a FROM n)`,
    count,
    expires,
    step,
    actors ? 1 : 0,
    SEED_ACTOR,
  );
}

const SEED_ACTOR = "https://s0.example/users/s";
const GROWN = 20_000;

const GROWTH = [
  { name: "no growth", grow: async () => {}, statements: 6, rows: 11, deleted: 5 },
  {
    name: "20,000 live rows of one actor",
    grow: (store: StoreStub) => grow(store, { count: GROWN, expires: LIVE }),
    statements: 6,
    rows: 11,
    deleted: 5,
  },
  {
    name: "20,000 expired rows of one actor, each expiry its own",
    grow: (store: StoreStub) => grow(store, { count: GROWN, expires: NOW - 1, step: 1 }),
    statements: SWEEP_BATCH,
    rows: 2 * SWEEP_BATCH,
    deleted: SWEEP_BATCH,
  },
  {
    name: "20,000 expired rows of one actor at one expiry",
    grow: (store: StoreStub) => grow(store, { count: GROWN, expires: NOW - 1 }),
    statements: SWEEP_BATCH,
    rows: 2 * SWEEP_BATCH,
    deleted: SWEEP_BATCH,
  },
  {
    name: "20,000 expired rows of 20,000 actors at one expiry",
    grow: (store: StoreStub) => grow(store, { count: GROWN, expires: NOW - 1, actors: true }),
    statements: SWEEP_BATCH,
    rows: 2 * SWEEP_BATCH,
    deleted: SWEEP_BATCH,
  },
] as const;

describe("the sweep of expired retractions (#1793)", () => {
  it.each(
    GROWTH.flatMap((growth) => (["jobs", "receive"] as const).map((caller) => [growth.name, caller, growth] as const)),
  )(
    "reads 2 rows a deleted row with %s, statistics over 5 rows of 5 actors (%s)",
    async (_name, caller, growth) => {
      const store = await migratedStore();
      // The statistics' world: 5 expired rows of 5 actors, the oldest of the Store.
      await sql(
        store,
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4)
				INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at)
				SELECT 'https://s' || i || '.example/users/s', 'https://s' || i || '.example/users/s/seed', ?1 FROM n`,
        NOW - 1_000_000,
      );
      await sql(store, "ANALYZE");
      expect(await sql(store, "SELECT stat FROM sqlite_stat1 WHERE idx = 'inbound_retractions'")).toEqual([
        { stat: "5 1 1" },
      ]);
      await growth.grow(store);
      const run = await swept(store, caller);
      // Each statement reads the walk's first entry and the row by its key; past the last expired row, one statement
      // reads at most the walk's first entry and deletes nothing, and ends the sweep.
      expect(run.statements.map(({ rows }) => rows).slice(0, growth.deleted)).toEqual(
        Array.from({ length: growth.deleted }, () => 2),
      );
      expect(run.statements.slice(growth.deleted).map(({ rows }) => rows <= 1)).toEqual(
        growth.deleted < SWEEP_BATCH ? [true] : [],
      );
      expect(run.statements).toHaveLength(growth.statements);
      expect(run.statements.reduce((sum, { rows }) => sum + rows, 0)).toBe(growth.rows);
      for (const statement of run.statements) {
        expect(statement).toMatchObject({ plan: [...KEY, WALK], sorted: false });
      }
      expect(run.deleted).toBe(growth.deleted);
      expect(run.written).toBe(growth.deleted);
      // The rows main's statement removes, by their stored bytes.
      expect(run.main).toHaveLength(growth.deleted);
      expect(run.removed).toEqual(run.main);
    },
    60_000,
  );

  it.each(["jobs", "receive"] as const)(
    "runs one DELETE and deletes nothing when every row is live (%s)",
    async (caller) => {
      const store = await migratedStore();
      await seed(store, ACTOR, "live", 0, 5, LIVE);
      await seed(store, OTHER, "live", 0, 5, NOW + 1);
      await sql(store, "ANALYZE");
      const run = await swept(store, caller);
      expect(run.statements).toHaveLength(1);
      expect(run.statements[0]).toMatchObject({ plan: [...KEY, WALK], sorted: false });
      expect(run.statements[0]!.rows).toBeLessThanOrEqual(1);
      expect([run.deleted, run.written, run.main]).toEqual([0, 0, []]);
      expect(await live(store, ACTOR)).toBe(5);
    },
    60_000,
  );

  it("removes the oldest, the boundary's ties first in key order by their bytes, and keeps live rows", async () => {
    const store = await migratedStore();
    const [a, b, c] = ["https://a.example/users/a", "https://b.example/users/b", "https://c.example/users/c"];
    const at = (actor: string, tag: string, from: number, count: number, expires: number) =>
      Array.from({ length: count }, (_, i) => [actor, `${actor}/${tag}/${String(from + i).padStart(3, "0")}`, expires]);
    const rows = [
      // Before the boundary: a target holding NUL, and one of each other actor.
      [a, `${a}/old\u0000nul`, NOW - 1],
      [b, `${b}/old`, NOW - 1],
      [c, `${c}/old`, NOW - 1],
      // At the boundary, NOW (expired): 60 of each actor, more than the batch has room for.
      ...at(a, "now", 0, 60, NOW),
      ...at(b, "now", 0, 60, NOW),
      ...at(c, "now", 0, 60, NOW),
      // Live, one millisecond past NOW.
      [a, `${a}/live`, NOW + 1],
      [b, `${b}/live`, NOW + 1],
    ];
    for (const [actor, target, expires] of rows) {
      await sql(
        store,
        "INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)",
        actor!,
        target!,
        expires!,
      );
    }
    // A target of malformed UTF-8 (an import's), at the boundary: after a's other targets, before b's, by its bytes.
    await sql(
      store,
      "INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, CAST(X'FFFE' AS TEXT), ?)",
      a,
      NOW,
    );
    expect(await sql(store, "SELECT count(*) AS n FROM inbound_retractions")).toEqual([{ n: 186 }]);
    const run = await swept(store, "jobs");
    // The 3 rows before the boundary, then 97 at it in (actor_uri, target_uri) order: a's 60, a's malformed one and
    // b's first 36.
    const removed = [
      keyOf(a, `${a}/old\u0000nul`),
      keyOf(b, `${b}/old`),
      keyOf(c, `${c}/old`),
      ...at(a, "now", 0, 60, NOW).map(([actor, target]) => keyOf(actor as string, target as string)),
      `text:${hex(a)} text:FFFE`,
      ...at(b, "now", 0, 36, NOW).map(([actor, target]) => keyOf(actor as string, target as string)),
    ];
    expect(removed).toHaveLength(SWEEP_BATCH);
    expect(run.removed).toEqual(removed.toSorted());
    expect(run.deleted).toBe(SWEEP_BATCH);
    // What stays at the boundary: b's last 24 and c's 60; and both live rows.
    const kept = await sql<{ key: string; expires_at: number }>(
      store,
      `SELECT ${KEY_SQL} AS key, expires_at FROM inbound_retractions ORDER BY key`,
    );
    expect(kept).toEqual(
      [...at(b, "now", 36, 24, NOW), ...at(c, "now", 0, 60, NOW), [a, `${a}/live`, NOW + 1], [b, `${b}/live`, NOW + 1]]
        .map(([actor, target, expires]) => ({ key: keyOf(actor as string, target as string), expires_at: expires }))
        .toSorted((x, y) => (x.key < y.key ? -1 : 1)),
    );
    // As main's statement removes.
    expect(run.removed).toEqual(run.main);
  }, 60_000);
});

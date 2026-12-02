import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { type InboundActivity, receiveActivity } from "../src/domain/inbox";
import { MAX_ACCOUNT_COUNT } from "../src/platform/stored-bounds";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { LOCAL } from "./inbox-helpers";
import { type PlannedStatement, plannedSql, scansOf } from "./read-helpers";

// #1789: an Accept of a local account's Follow finds the follow by a point lookup per local account (ourFollowById,
// src/domain/inbox.ts), and the follower's following count gains the one edge the Accept moved from pending to
// accepted, with no recount.

const VIEWER = "600000000000000001";
const OTHER = "600000000000000002";
const BOB = "550000000000000000";
const BOB_URI = "https://far.example/users/bob";
const FOLLOW = "https://kopje.test/ap/users/viewer#follows/1";
const GROWN = 10_000;

// The Follow the Accept embeds names no follower, so the lookup by the id alone answers.
const ACCEPT: InboundActivity = {
  type: "Accept",
  id: `${BOB_URI}#accept`,
  object: { id: FOLLOW, type: "Follow", actor: null, object: BOB_URI },
};

// The Follow names the viewer, and the viewer's follow carries no id (made before outbound delivery, or migrated): the
// pair answers (ourFollowByPair).
const PAIR_ACCEPT: InboundActivity = {
  type: "Accept",
  id: `${BOB_URI}#accept`,
  object: { id: FOLLOW, type: "Follow", actor: "https://kopje.test/ap/users/viewer", object: BOB_URI },
};

// Five local accounts, bob (remote), and the viewer's pending follow of bob under FOLLOW.
function build(db: SqlStorage): void {
  for (const [id, name] of [
    [VIEWER, "viewer"],
    [OTHER, "other"],
    ["600000000000000003", "l3"],
    ["600000000000000004", "l4"],
    ["600000000000000005", "l5"],
  ]) {
    db.exec(
      "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
      id,
      `https://kopje.test/ap/users/${name}`,
      name,
    );
    db.exec(
      `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')`,
      id,
      `${name}@example.com`,
    );
  }
  db.exec(
    "INSERT INTO accounts (id, uri, username, domain, inbox_url) VALUES (?, ?, 'bob', 'far.example', 'https://far.example/inbox')",
    BOB,
    BOB_URI,
  );
  db.exec(
    "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, 'pending', ?)",
    VIEWER,
    BOB,
    FOLLOW,
  );
}

function accept(
  db: SqlStorage,
  state: DurableObjectState,
  plans: PlannedStatement[] = [],
  pattern = /./,
  activity = ACCEPT,
) {
  return receiveActivity.run(
    plannedSql(db, pattern, plans),
    { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: BOB_URI, actor: null, actorRevision: null, activity },
    (fn) => state.storage.transactionSync(fn),
  );
}

const LOOKUP = /SELECT min\(\(SELECT f\.id FROM follows f INDEXED BY follows_pair/;
const INCREMENT = /UPDATE accounts SET following_count = /;

// RES-7: what the Accept reads stays the same under statistics taken before the Store grew, as unrelated pending follows
// and the follower's own accepted followers grow (10,000 each), whether the follow is found by its id alone or by the
// pair.
describe("an Accept under stale statistics (RES-7)", () => {
  async function measured(grow: boolean, path: "id" | "pair") {
    const store = await migratedStore();
    return runInDurableObject(store, (_instance, state) => {
      const db = state.storage.sql;
      build(db);
      if (path === "pair") {
        db.exec("UPDATE follows SET uri = NULL WHERE account_id = ?", VIEWER);
      }
      const remotes = (n: number, base: string) =>
        db.exec(
          `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ?1 - 1)
					INSERT INTO accounts (id, uri, username, domain) SELECT CAST(?2 + i AS TEXT), 'https://f.example/u' || ?2 || i, 'u' || ?2 || i, 'f.example' FROM k`,
          n,
          base,
        );
      const follows = (base: string, target: string, followState: string) =>
        db.exec(
          `INSERT INTO follows (account_id, target_account_id, state)
					SELECT id, ?2, ?3 FROM accounts WHERE id >= ?1 AND id < CAST(CAST(?1 AS INTEGER) + 100000 AS TEXT)`,
          base,
          target,
          followState,
        );
      // A small Store, analyzed: one of each kind of follow.
      remotes(1, "300000000000000000");
      follows("300000000000000000", OTHER, "pending");
      follows("300000000000000000", VIEWER, "accepted");
      db.exec("ANALYZE");
      if (grow) {
        remotes(GROWN, "310000000000000000");
        follows("310000000000000000", OTHER, "pending");
        follows("310000000000000000", VIEWER, "accepted");
      }
      const grown = db.exec<{ n: number }>("SELECT count(*) AS n FROM follows").one().n;
      const plans: PlannedStatement[] = [];
      const result = accept(db, state, plans, /./, path === "pair" ? PAIR_ACCEPT : ACCEPT);
      const count = db.exec<{ n: number }>("SELECT following_count AS n FROM accounts WHERE id = ?", VIEWER).one().n;
      return { result, count, plans, grown };
    });
  }

  it.each(["id", "pair"] as const)(
    "by the %s: reads the same rows, with no Bloom filter and no scan of follows",
    async (path) => {
      const few = await measured(false, path);
      const many = await measured(true, path);
      expect(many.grown - few.grown).toBe(2 * GROWN);
      expect([few.result, many.result]).toEqual([
        expect.objectContaining({ reason: "follow-accepted" }),
        expect.objectContaining({ reason: "follow-accepted" }),
      ]);
      // The viewer had no accepted follow: the stored 0 was exact.
      expect([few.count, many.count]).toEqual([1, 1]);
      expect(many.plans.map((p) => [p.query, p.rows])).toEqual(few.plans.map((p) => [p.query, p.rows]));
      for (const { query, plan } of many.plans) {
        expect([query, plan.filter((d) => /BLOOM FILTER ON (f|o|follows)\b/.test(d))]).toEqual([query, []]);
        expect([query, scansOf(plan, ["f", "o", "follows"])]).toEqual([query, []]);
      }
      // By the id alone, the lookup reads one entry per local account, the viewer's follow of bob by its pair and then by
      // its key; the count reads the follower's row, on either path.
      const rowsOf = (plans: PlannedStatement[], pattern: RegExp) =>
        plans.filter((p) => pattern.test(p.query)).map((p) => p.rows);
      for (const run of [few, many]) {
        if (path === "id") {
          expect(rowsOf(run.plans, LOOKUP)).toEqual([7]);
        }
        expect(rowsOf(run.plans, INCREMENT)).toEqual([1]);
      }
    },
    60_000,
  );
});

// The count the Accept writes: the follower's following_count plus the one edge, as an integer from 0 to
// MAX_ACCOUNT_COUNT whatever was stored (an import may store any value under the column's INTEGER affinity), and nothing
// when the follow was already accepted.
describe("an Accept's following count", () => {
  type Stored = { type: string; value: number | string };

  async function accepted(stored: string, pending = true) {
    const store = await migratedStore();
    return runInDurableObject(store, (_instance, state) => {
      const db = state.storage.sql;
      build(db);
      if (!pending) {
        db.exec("UPDATE follows SET state = 'accepted'");
      }
      db.exec(`UPDATE accounts SET following_count = ${stored}, followers_count = 3 WHERE id = ?`, VIEWER);
      const read = () =>
        db
          .exec<{ id: string; type: string; value: number | string; followers: number }>(
            `SELECT id, typeof(following_count) AS type,
							CASE typeof(following_count) WHEN 'blob' THEN hex(following_count) ELSE following_count END AS value,
							followers_count AS followers
						FROM accounts ORDER BY id`,
          )
          .toArray();
      const before = read();
      const plans: PlannedStatement[] = [];
      const result = accept(db, state, plans, INCREMENT);
      const after = read();
      const viewer = (rows: typeof before): Stored => {
        const row = rows.find((r) => r.id === VIEWER)!;
        return { type: row.type, value: row.value };
      };
      const others = (rows: typeof before) =>
        rows.map(({ id, type, value, followers }) =>
          id === VIEWER ? { id, followers } : { id, type, value, followers },
        );
      return {
        result,
        before: viewer(before),
        after: viewer(after),
        unchanged: others(after),
        expected: others(before),
        increments: plans.length,
      };
    });
  }

  it("grows by one on the accepted edge, and leaves the followers count and bob's as they are", async () => {
    const r = await accepted("4");
    expect(r.result).toMatchObject({ applied: true, reason: "follow-accepted" });
    expect([r.before, r.after]).toEqual([
      { type: "integer", value: 4 },
      { type: "integer", value: 5 },
    ]);
    expect(r.unchanged).toEqual(r.expected);
    expect(r.increments).toBe(1);
  });

  // The guarded branch ran: the Accept found the follow and answered it as a duplicate.
  it("a redelivered Accept changes no count", async () => {
    const r = await accepted("4", false);
    expect(r.result).toMatchObject({ applied: false, reason: "duplicate" });
    expect(r.after).toEqual({ type: "integer", value: 4 });
    expect(r.unchanged).toEqual(r.expected);
    expect(r.increments).toBe(0);
  });

  it.each<[string, Stored, Stored]>([
    ["the largest", { type: "integer", value: MAX_ACCOUNT_COUNT }, { type: "integer", value: MAX_ACCOUNT_COUNT }],
    [String(MAX_ACCOUNT_COUNT + 1), { type: "integer", value: MAX_ACCOUNT_COUNT + 1 }, { type: "integer", value: 1 }],
    ["'5x'", { type: "text", value: "5x" }, { type: "integer", value: 1 }],
    ["2.5", { type: "real", value: 2.5 }, { type: "integer", value: 1 }],
    ["-5", { type: "integer", value: -5 }, { type: "integer", value: 1 }],
    ["X'35'", { type: "blob", value: "35" }, { type: "integer", value: 1 }],
  ])("stored %s: an integer within the stored range", async (stored, before, after) => {
    const literal = stored === "the largest" ? String(MAX_ACCOUNT_COUNT) : stored;
    const r = await accepted(literal);
    expect(r.result).toMatchObject({ applied: true, reason: "follow-accepted" });
    expect([r.before, r.after]).toEqual([before, after]);
    expect(r.unchanged).toEqual(r.expected);
  });
});

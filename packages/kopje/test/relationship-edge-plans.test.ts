import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { answerFollowRequest } from "../src/domain/account-actions";
import { relationships, searchAccounts } from "../src/domain/accounts";
import { type InboundActivity, receiveActivity } from "../src/domain/inbox";
import { parseRemoteStatus } from "../src/federation/remote-status";
import type { StoreStub } from "../src/platform/store-client";
import type { StoreOperation } from "../src/platform/store-kernel";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { LOCAL } from "./inbox-helpers";
import { PUBLIC } from "./inbox-status-helpers";
import { singletonStatistics } from "./plan-audit-store";
import { expectBeside, PlanWitness } from "./plan-witness";
import { type PlannedStatement, plannedSql, scansOf } from "./read-helpers";

// RES-7 witnesses of the edges a relationship, an answered follow request and an inbound activity read by their keys
// (follows_pair, follows_accepted, blocks_pair, mutes_pair, favourites_pair, favourite_likes_uri and
// favourites_account, notifications_natural, statuses by uri and statuses_unresolved_reply; an Accept's follow, an
// arriving status's subscribers and an undone interaction's notifications from the local accounts), under the plan
// audit's singleton statistics and under ANALYZE of the Store as read: the rows they read stay the same as the
// neighbours they never touch grow on both sides of their keys (accounts whose ids and URIs sort below and above the
// subject's, their follows, bob's followers among them, blocks, mutes, favourites, Like ids and notifications), and as
// the viewer's follows and bob's favourites grow. The walks the keys still allow (a remote actor's own follows and
// blocks by uri) are #1481's: the inbox writes only edges with a local target, but an import does not hold them to it.

const VIEWER = "600000000000000001";
const VIEWER_URI = "https://kopje.test/ap/users/viewer";
const OTHER = "600000000000000002";
const BOB = "550000000000000000";
const BOB_URI = "https://far.example/users/bob";
const STATUS = "920000000000000000";
const STATUS_URI = "https://kopje.test/ap/o/viewer1";
const AT = new Date(NOW).toISOString();
const STATISTICS = ["singleton", "analyzed"] as const;
// Neighbours per side: each side's accepted follows of the viewer past ACCOUNT_RECENT_LIMIT (5,000), so the following
// search's first source is full of the lower side's in either world.
const FEW = 7_800;
const MANY = 15_600;

// The viewer and another local account, bob (remote), the viewer's status; then `n` remote accounts on each side of
// bob's id and URI, each followed by the viewer (a third pending, the rest accepted, with post notifications) and muted
// by it, each following the viewer (pending) and bob (accepted, with post notifications), followed by bob, and blocking the viewer by uri, each with a status that replies to a status not
// yet stored and that the viewer and bob favourited (bob by a tracked Like id), each having favourited the viewer's
// status (by a tracked Like id), and notifications of each kind from each to the viewer and from bob to the other local
// account.
async function world(n: number): Promise<StoreStub> {
  const store = await migratedStore();
  await runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    for (const [id, name] of [
      [VIEWER, "viewer"],
      [OTHER, "other"],
    ]) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
        id,
        `https://kopje.test/ap/users/${name}`,
        name,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')`,
        id,
        `${name}@example.com`,
      );
    }
    sql.exec(
      `INSERT INTO accounts (id, uri, username, domain, inbox_url, search_text, created_at)
			VALUES (?, ?, 'bob', 'far.example', 'https://far.example/inbox', 'bob@far.example', '2026-01-01T00:00:00.000Z')`,
      BOB,
      BOB_URI,
    );
    sql.exec(
      "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('app', 's', 'app', 'urn:ietf:wg:oauth:2.0:oob', 'read write follow')",
    );
    sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES ('viewer', 'access', 'app', ?, 'read write follow')",
      VIEWER,
    );
    const at = AT;
    sql.exec(
      "INSERT INTO statuses (id, uri, account_id, visibility, published_at) VALUES (?, ?, ?, 'public', ?)",
      STATUS,
      STATUS_URI,
      VIEWER,
      at,
    );
    for (const [base, host, statuses] of [
      ["400000000000000000", "a.example", "930000000000000000"],
      ["700000000000000000", "z.example", "940000000000000000"],
    ] as const) {
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO accounts (id, uri, username, domain, search_text)
				SELECT CAST(?2 + i AS TEXT), 'https://' || ?3 || '/users/u' || i, 'u' || i, ?3, 'u' || i || '@' || ?3 FROM n`,
        n,
        base,
        host,
      );
      const range = `id >= '${base}' AND id < '${BigInt(base) + BigInt(n)}'`;
      sql.exec(
        `INSERT INTO follows (account_id, target_account_id, state, notify)
				SELECT ?1, id, CASE WHEN (CAST(id AS INTEGER) - ?2) % 3 = 2 THEN 'pending' ELSE 'accepted' END, 1
				FROM accounts WHERE ${range}`,
        VIEWER,
        base,
      );
      sql.exec(
        `INSERT INTO follows (account_id, target_account_id, state, uri)
				SELECT id, ?, 'pending', uri || '#follow' FROM accounts WHERE ${range}`,
        VIEWER,
      );
      sql.exec(`INSERT INTO mutes (account_id, target_account_id) SELECT ?, id FROM accounts WHERE ${range}`, VIEWER);
      // Followers of bob, as an import may hold them (the inbox writes only follows with a local side).
      sql.exec(
        `INSERT INTO follows (account_id, target_account_id, state, notify, uri)
				SELECT id, ?, 'accepted', 1, uri || '#bob' FROM accounts WHERE ${range}`,
        BOB,
      );
      // Bob's own follows of each, as an import may hold them.
      sql.exec(
        `INSERT INTO follows (account_id, target_account_id, state, uri)
				SELECT ?, id, 'accepted', uri || '#from-bob' FROM accounts WHERE ${range}`,
        BOB,
      );
      sql.exec(
        `INSERT INTO blocks (account_id, target_account_id, uri) SELECT id, ?, uri || '#block' FROM accounts WHERE ${range}`,
        VIEWER,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, published_at, in_reply_to_uri)
				SELECT CAST(?1 + CAST(id AS INTEGER) - ?2 AS TEXT), uri || '/s', id, 'public', ?3, uri || '/unknown'
				FROM accounts WHERE ${range}`,
        statuses,
        base,
        at,
      );
      // The side's statuses.
      const own = `account_id IN (SELECT id FROM accounts WHERE ${range})`;
      sql.exec(`INSERT INTO favourites (account_id, status_id) SELECT ?, id FROM statuses WHERE ${own}`, VIEWER);
      sql.exec(`INSERT INTO favourites (account_id, status_id) SELECT id, ? FROM accounts WHERE ${range}`, STATUS);
      sql.exec(`INSERT INTO favourites (account_id, status_id) SELECT ?, id FROM statuses WHERE ${own}`, BOB);
      sql.exec(
        `INSERT INTO favourite_likes (favourite_id, uri, received_at)
				SELECT f.id, CASE WHEN f.account_id = ?1 THEN ?2 || '#like-' || f.status_id ELSE a.uri || '#like' END, ?3
				FROM favourites f JOIN accounts a ON a.id = f.account_id
				WHERE (f.account_id = ?1 AND f.status_id IN (SELECT id FROM statuses WHERE ${own}))
					OR (f.status_id = ?4 AND f.${own})`,
        BOB,
        BOB_URI,
        NOW,
        STATUS,
      );
      for (const type of ["follow_request", "favourite", "reblog"]) {
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, status_id)
					SELECT ?, ?, id, CASE WHEN ? = 'follow_request' THEN NULL ELSE ? END FROM accounts WHERE ${range}`,
          VIEWER,
          type,
          type,
          STATUS,
        );
      }
      sql.exec(
        `INSERT INTO notifications (account_id, type, from_account_id, status_id)
				SELECT ?, 'favourite', ?, id FROM statuses WHERE ${own}`,
        OTHER,
        BOB,
      );
    }
    // Each grown table holds what the world says of it.
    const counts = sql
      .exec<{ likes: number; replies: number; notified: number }>(
        `SELECT (SELECT count(*) FROM favourite_likes) AS likes,
					(SELECT count(*) FROM statuses WHERE in_reply_to_uri IS NOT NULL) AS replies,
					(SELECT count(*) FROM notifications) AS notified`,
      )
      .one();
    expect(counts).toEqual({ likes: 4 * n, replies: 2 * n, notified: 8 * n });
  });
  return store;
}

type Case = {
  // The statements witnessed, and the tables (by their names in them) none of them may scan; `witnessed`, a statement
  // among them that must have run.
  pattern: RegExp;
  scanned: string[];
  witnessed?: RegExp;
  // The subject's own rows, on top of the world.
  subject: string[];
  run: (sql: SqlStorage, transact: Transact) => unknown;
  // What the subject's run answers, in part.
  answer: unknown;
  // A count the run leaves at 0.
  left?: string;
};

type Transact = <T>(fn: () => T) => T;

function api<I>(operation: StoreOperation<I, unknown>, input: Omit<I, "credential">, scope: string) {
  return (sql: SqlStorage, transact: Transact) =>
    operation.run(sql, { credential: { tokenHash: "viewer", scope, now: NOW }, ...input } as I, transact);
}

function inbound(activity: InboundActivity) {
  return (sql: SqlStorage, transact: Transact) =>
    receiveActivity.run(
      sql,
      { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: BOB_URI, actor: null, actorRevision: null, activity },
      transact,
    );
}

const reply = parseRemoteStatus({
  id: `${BOB_URI}/statuses/new`,
  type: "Note",
  published: "2026-10-11T12:00:00Z",
  attributedTo: BOB_URI,
  to: [PUBLIC],
  cc: [`${BOB_URI}/followers`],
  content: "<p>new</p>",
})!;

const CASES: Record<string, Case> = {
  relationships: {
    pattern: /AS muting_notifications/,
    scanned: ["fo", "fb", "m"],
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state) VALUES ('${VIEWER}', '${BOB}', 'accepted')`,
      `INSERT INTO follows (account_id, target_account_id, state) VALUES ('${BOB}', '${VIEWER}', 'accepted')`,
      `INSERT INTO mutes (account_id, target_account_id) VALUES ('${VIEWER}', '${BOB}')`,
    ],
    run: api(relationships, { ids: [BOB] }, "read"),
    answer: { status: "ok", value: [{ id: BOB, following: true, followed_by: true, muting: true }] },
  },
  "following search": {
    pattern: /^WITH candidates/,
    scanned: ["f", "follows", "accounts", "a"],
    subject: [`INSERT INTO follows (account_id, target_account_id, state) VALUES ('${VIEWER}', '${BOB}', 'accepted')`],
    run: api(
      searchAccounts,
      {
        query: "bob@far.example",
        following: true,
        limit: 20,
        offset: 0,
        localDomain: "kopje.test",
        present: { origin: "https://kopje.test" },
      },
      "read",
    ),
    answer: { status: "ok", value: [{ id: BOB }] },
  },
  "answered follow request": {
    pattern: /f\.state = 'pending'|type = 'follow_request'/,
    scanned: ["f", "a", "notifications"],
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state, uri) VALUES ('${BOB}', '${VIEWER}', 'pending', '${BOB_URI}#f')`,
      `INSERT INTO notifications (account_id, type, from_account_id) VALUES ('${VIEWER}', 'follow_request', '${BOB}')`,
    ],
    run: api(answerFollowRequest, { account: BOB, decision: "reject", now: NOW }, "write"),
    answer: { status: "ok", value: { status: "ok", relationship: { id: BOB, followed_by: false, requested: false } } },
  },
  "Accept of our follow": {
    pattern: /AS follower FROM follows (INDEXED BY follows_pair|o\s)/,
    scanned: ["f", "o"],
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state, uri) VALUES ('${VIEWER}', '${BOB}', 'pending', '${VIEWER_URI}#f')`,
    ],
    run: inbound({
      type: "Accept",
      id: `${BOB_URI}#accept`,
      object: { id: `${VIEWER_URI}#f`, type: "Follow", actor: VIEWER_URI, object: BOB_URI },
    }),
    answer: { applied: true, reason: "follow-accepted" },
  },
  "Undo of a follow": {
    pattern: /AS target FROM follows INDEXED BY follows_pair\s+WHERE account_id = \?/,
    scanned: ["follows"],
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state, uri) VALUES ('${BOB}', '${VIEWER}', 'accepted', '${BOB_URI}#f')`,
    ],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#f`, type: null, actor: BOB_URI, object: VIEWER_URI },
    }),
    answer: { applied: true, reason: "undone" },
  },
  // A typed Undo of a Follow or a Block ends the edge to the account its object names, found by the pair (#1773).
  "typed Undo of a follow": {
    pattern: /FROM follows INDEXED BY follows_pair|DELETE FROM follows/,
    scanned: ["follows"],
    witnessed: /AS uri\s+FROM follows INDEXED BY follows_pair/,
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state, uri) VALUES ('${BOB}', '${VIEWER}', 'accepted', NULL)`,
    ],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#f`, type: "Follow", actor: BOB_URI, object: VIEWER_URI },
    }),
    answer: { applied: true, reason: "undone" },
    left: `SELECT count(*) AS n FROM follows WHERE account_id = '${BOB}' AND target_account_id = '${VIEWER}'`,
  },
  "typed Undo of a block": {
    pattern: /blocks INDEXED BY blocks_pair/,
    scanned: ["blocks"],
    witnessed: /AS uri\s+FROM blocks INDEXED BY blocks_pair/,
    subject: [`INSERT INTO blocks (account_id, target_account_id, uri) VALUES ('${BOB}', '${VIEWER}', '${BOB_URI}#b')`],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#other`, type: "Block", actor: BOB_URI, object: VIEWER_URI },
    }),
    answer: { applied: true, reason: "undone" },
    left: `SELECT count(*) AS n FROM blocks WHERE account_id = '${BOB}' AND target_account_id = '${VIEWER}'`,
  },
  "Undo of a block": {
    pattern: /FROM blocks INDEXED BY blocks_pair/,
    scanned: ["blocks"],
    subject: [`INSERT INTO blocks (account_id, target_account_id, uri) VALUES ('${BOB}', '${VIEWER}', '${BOB_URI}#b')`],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#b`, type: null, actor: BOB_URI, object: null },
    }),
    answer: { applied: true, reason: "undone" },
  },
  Announce: {
    pattern: /AS local\s/,
    scanned: ["s", "l"],
    subject: [],
    run: inbound({
      type: "Announce",
      id: `${BOB_URI}/boosts/1`,
      object: STATUS_URI,
      embedded: null,
      to: [PUBLIC],
      cc: [],
      published: null,
      raw: "{}",
    }),
    answer: { applied: true, reason: "boosted" },
  },
  "Undo of a converted favourite": {
    pattern: /CROSS JOIN favourites f|type = 'favourite' AND from_account_id/,
    scanned: ["s", "f", "notifications"],
    subject: [
      `INSERT INTO favourites (account_id, status_id) VALUES ('${BOB}', '${STATUS}')`,
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${VIEWER}', 'favourite', '${BOB}', '${STATUS}')`,
      // Another recipient's, as an import may hold it: the Undo removes it too.
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${OTHER}', 'favourite', '${BOB}', '${STATUS}')`,
    ],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#like`, type: "Like", actor: BOB_URI, object: STATUS_URI },
    }),
    answer: { applied: true, reason: "undone" },
    left: `SELECT count(*) AS n FROM notifications WHERE type = 'favourite' AND from_account_id = '${BOB}' AND status_id = '${STATUS}'`,
  },
  // A typed Like's tracked id matches only the favourite of the status its object names: that status by its key.
  "Undo of a tracked like": {
    pattern: /favourite_likes_uri|type = 'favourite' AND from_account_id|FROM statuses WHERE id = \? AND uri = \?/,
    scanned: ["l", "f", "notifications", "statuses"],
    subject: [
      `INSERT INTO favourites (id, account_id, status_id) VALUES (990000, '${BOB}', '${STATUS}')`,
      `INSERT INTO favourite_likes (favourite_id, uri, received_at) VALUES (990000, '${BOB_URI}#tracked', ${NOW})`,
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${VIEWER}', 'favourite', '${BOB}', '${STATUS}')`,
      // Another recipient's, as an import may hold it: the Undo removes it too.
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${OTHER}', 'favourite', '${BOB}', '${STATUS}')`,
    ],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}#tracked`, type: "Like", actor: BOB_URI, object: STATUS_URI },
    }),
    answer: { applied: true, reason: "undone" },
    left: `SELECT count(*) AS n FROM notifications WHERE type = 'favourite' AND from_account_id = '${BOB}' AND status_id = '${STATUS}'`,
  },
  "Undo of a boost": {
    pattern: /type = 'reblog' AND from_account_id/,
    scanned: ["notifications", "s"],
    subject: [
      `INSERT INTO statuses (id, uri, account_id, visibility, reblog_of_id, published_at) VALUES ('950000000000000000', '${BOB_URI}/boosts/1', '${BOB}', 'public', '${STATUS}', '${AT}')`,
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${VIEWER}', 'reblog', '${BOB}', '${STATUS}')`,
      `INSERT INTO notifications (account_id, type, from_account_id, status_id) VALUES ('${OTHER}', 'reblog', '${BOB}', '${STATUS}')`,
    ],
    run: inbound({
      type: "Undo",
      id: `${BOB_URI}#undo`,
      object: { id: `${BOB_URI}/boosts/1`, type: "Announce", actor: BOB_URI, object: STATUS_URI },
    }),
    answer: { applied: true, reason: "undone" },
    left: `SELECT count(*) AS n FROM notifications WHERE type = 'reblog' AND from_account_id = '${BOB}' AND status_id = '${STATUS}'`,
  },
  Create: {
    pattern: /statuses_unresolved_reply|f\.notify = 1/,
    scanned: ["statuses", "f"],
    subject: [
      `INSERT INTO follows (account_id, target_account_id, state, notify) VALUES ('${VIEWER}', '${BOB}', 'accepted', 1)`,
      `INSERT INTO statuses (id, uri, account_id, visibility, in_reply_to_uri, published_at) VALUES ('950000000000000001', 'https://z.example/users/u0/r', '700000000000000000', 'public', '${BOB_URI}/statuses/new', '${AT}')`,
    ],
    run: inbound({ type: "Create", id: `${BOB_URI}/statuses/new/activity`, object: reply }),
    answer: { applied: true, reason: "created" },
  },
};

async function planned(statistics: (typeof STATISTICS)[number], n: number, c: Case) {
  const store = await world(n);
  return runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    for (const statement of c.subject) {
      sql.exec(statement);
    }
    if (statistics === "singleton") {
      singletonStatistics(sql);
    } else {
      sql.exec("ANALYZE");
    }
    const plans: PlannedStatement[] = [];
    const result = c.run(plannedSql(sql, c.pattern, plans), (fn) => state.storage.transactionSync(fn));
    const left = c.left === undefined ? 0 : sql.exec<{ n: number }>(c.left).one().n;
    return { result, plans, left };
  });
}

describe("relationship and inbound edges with grown neighbours (RES-7)", () => {
  it.each(STATISTICS.flatMap((statistics) => Object.keys(CASES).map((name) => [statistics, name] as const)))(
    "%s statistics: %s reads the same rows",
    async (statistics, name) => {
      const c = CASES[name]!;
      const few = await planned(statistics, FEW, c);
      const many = await planned(statistics, MANY, c);
      expect(few.result).toMatchObject(c.answer as object);
      expect([few.left, many.left]).toEqual([0, 0]);
      expect(many.result).toEqual(few.result);
      expect(many.plans.length).toBeGreaterThan(0);
      if (c.witnessed !== undefined) {
        expect(many.plans.some((p) => c.witnessed!.test(p.query))).toBe(true);
      }
      for (const { plan } of many.plans) {
        expect(scansOf(plan, c.scanned)).toEqual([]);
      }
      expect(many.plans.map((p) => p.rows)).toEqual(few.plans.map((p) => p.rows));
    },
    120_000,
  );
});

// Follows sharing one uri (no constraint makes it unique; an import may hold them): an Accept answers the follow of the
// follower its Follow names, else the oldest; an Undo of a Follow given without a type ends the follow of the target
// it names, else the oldest, and a typed one only the follow of the local account its object names, whatever its uri.
// The same under no statistics, the plan audit's singleton ones, and ANALYZE.
const SHARED = `${BOB_URI}#shared`;
const OTHER_URI = "https://kopje.test/ap/users/other";
const CAROL = "560000000000000000";
const CAROL_URI = "https://far.example/users/carol";

async function shared(
  statistics: "none" | (typeof STATISTICS)[number],
  rows: [string, string, string][],
  activity: InboundActivity,
) {
  const store = await migratedStore();
  return runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    for (const [id, name] of [
      [VIEWER, "viewer"],
      [OTHER, "other"],
    ]) {
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
        id,
        `https://kopje.test/ap/users/${name}`,
        name,
      );
      sql.exec(
        `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')`,
        id,
        `${name}@example.com`,
      );
    }
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain, inbox_url) VALUES (?, ?, 'bob', 'far.example', 'https://far.example/inbox')",
      BOB,
      BOB_URI,
    );
    sql.exec(
      "INSERT INTO accounts (id, uri, username, domain, inbox_url) VALUES (?, ?, 'carol', 'far.example', 'https://far.example/inbox')",
      CAROL,
      CAROL_URI,
    );
    for (const [follower, target, followState] of rows) {
      sql.exec(
        "INSERT INTO follows (account_id, target_account_id, state, uri) VALUES (?, ?, ?, ?)",
        follower,
        target,
        followState,
        SHARED,
      );
    }
    if (statistics === "singleton") {
      singletonStatistics(sql);
    } else if (statistics === "analyzed") {
      sql.exec("ANALYZE");
    }
    const result = receiveActivity.run(
      sql,
      { now: NOW, storeNow: NOW, origin: LOCAL, actorUri: BOB_URI, actor: null, actorRevision: null, activity },
      (fn) => state.storage.transactionSync(fn),
    );
    const follows = sql
      .exec<{ follower: string; target: string; state: string }>(
        "SELECT account_id AS follower, target_account_id AS target, state FROM follows ORDER BY id",
      )
      .toArray();
    return { reason: (result as { reason?: string }).reason, follows };
  });
}

describe("follows sharing one uri", () => {
  const accept = (actor: string | null): InboundActivity => ({
    type: "Accept",
    id: `${BOB_URI}#accept`,
    object: { id: SHARED, type: "Follow", actor, object: BOB_URI },
  });
  const undo = (object: string, type: "Follow" | null = null): InboundActivity => ({
    type: "Undo",
    id: `${BOB_URI}#undo`,
    object: { id: SHARED, type, actor: BOB_URI, object },
  });

  it.each(["none", ...STATISTICS] as const)(
    "an Accept answers the named follower's, else the oldest (%s)",
    async (s) => {
      // The pending follow the older, of the lower or the higher local account.
      expect(
        await shared(
          s,
          [
            [VIEWER, BOB, "pending"],
            [OTHER, BOB, "accepted"],
          ],
          accept(null),
        ),
      ).toEqual({
        reason: "follow-accepted",
        follows: [
          { follower: VIEWER, target: BOB, state: "accepted" },
          { follower: OTHER, target: BOB, state: "accepted" },
        ],
      });
      expect(
        await shared(
          s,
          [
            [OTHER, BOB, "pending"],
            [VIEWER, BOB, "accepted"],
          ],
          accept(null),
        ),
      ).toEqual({
        reason: "follow-accepted",
        follows: [
          { follower: OTHER, target: BOB, state: "accepted" },
          { follower: VIEWER, target: BOB, state: "accepted" },
        ],
      });
      // Naming the accepted one's follower: the pending one stays pending.
      expect(
        await shared(
          s,
          [
            [VIEWER, BOB, "pending"],
            [OTHER, BOB, "accepted"],
          ],
          accept(OTHER_URI),
        ),
      ).toMatchObject({
        follows: [
          { follower: VIEWER, target: BOB, state: "pending" },
          { follower: OTHER, target: BOB, state: "accepted" },
        ],
      });
    },
  );

  it.each(["none", ...STATISTICS] as const)("an Undo ends the named target's, else the oldest (%s)", async (s) => {
    for (const [first, second] of [
      [VIEWER, OTHER],
      [OTHER, VIEWER],
    ] as const) {
      const rows: [string, string, string][] = [
        [BOB, first, "accepted"],
        [BOB, second, "accepted"],
      ];
      for (const [named, kept] of [
        [first, second],
        [second, first],
      ] as const) {
        const uri = named === VIEWER ? VIEWER_URI : OTHER_URI;
        expect(await shared(s, rows, undo(uri))).toEqual({
          reason: "undone",
          follows: [{ follower: BOB, target: kept, state: "accepted" }],
        });
      }
      // A target that has none of them: the oldest.
      expect(await shared(s, rows, undo(BOB_URI))).toMatchObject({
        follows: [{ follower: BOB, target: second, state: "accepted" }],
      });
    }
    // A named remote target (an import may hold a follow of one): its follow ends, not the older local one.
    expect(
      await shared(
        s,
        [
          [BOB, VIEWER, "accepted"],
          [BOB, CAROL, "accepted"],
        ],
        undo(CAROL_URI),
      ),
    ).toEqual({ reason: "undone", follows: [{ follower: BOB, target: VIEWER, state: "accepted" }] });
  });

  it.each(["none", ...STATISTICS] as const)("a typed Undo ends the named local account's only (%s)", async (s) => {
    const rows: [string, string, string][] = [
      [BOB, VIEWER, "accepted"],
      [BOB, OTHER, "accepted"],
      [BOB, CAROL, "accepted"],
    ];
    expect(await shared(s, rows, undo(OTHER_URI, "Follow"))).toEqual({
      reason: "undone",
      follows: [
        { follower: BOB, target: VIEWER, state: "accepted" },
        { follower: BOB, target: CAROL, state: "accepted" },
      ],
    });
    // A remote account, or one that is not stored: nothing ends.
    for (const named of [CAROL_URI, BOB_URI, "https://kopje.test/ap/users/nobody"]) {
      expect(await shared(s, rows, undo(named, "Follow"))).toEqual({
        reason: "unknown-target",
        follows: rows.map(([follower, target, state]) => ({ follower, target, state })),
      });
    }
  });
});

// An Accept whose Follow names no follower answers the oldest of the local accounts' follows of the actor carrying its id
// (ourFollowById's second lookup, src/domain/inbox.ts), beside main's statement: the same follow under the plan audit's
// singleton statistics and ANALYZE, read in no more rows under ANALYZE. Among bob's follows: a remote follower's carrying
// the id, of the lowest id; two local accounts' carrying it, the later-numbered account's of the lower id (2 and 10, so
// an order of the ids' text picks the other); a local account's without an id; one whose id is the shared one, a NUL
// byte and more.
describe("an Accept's follow by its id alone, beside main's", () => {
  const L3 = "600000000000000003";
  const L4 = "600000000000000004";
  const NUL = `${SHARED}\u0000x`;
  const WITNESS = new PlanWitness(
    {
      a099efaec4b6c8dd: {
        // ourFollowById's second lookup, origin/main.
        sql: "SELECT CAST(f.id AS TEXT) AS id, f.account_id AS follower FROM local_accounts l INDEXED BY sqlite_autoindex_local_accounts_1 CROSS JOIN follows f INDEXED BY follows_pair ON f.account_id = l.account_id AND f.target_account_id = ?2 WHERE f.uri = ?1 ORDER BY f.id LIMIT 1",
        text: "SELECT CAST(o.id AS TEXT) AS id, o.account_id AS follower FROM follows o WHERE o.id = (SELECT min((SELECT f.id FROM follows f INDEXED BY follows_pair WHERE f.account_id = l.account_id AND f.target_account_id = ?2 AND f.uri = ?1)) FROM local_accounts l INDEXED BY sqlite_autoindex_local_accounts_1)",
      },
    },
    /AS follower FROM follows/,
  );

  async function accepted(statistics: (typeof STATISTICS)[number], uri: string) {
    const store = await migratedStore();
    return runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      for (const [id, name] of [
        [VIEWER, "viewer"],
        [OTHER, "other"],
        [L3, "l3"],
        [L4, "l4"],
      ]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
          id,
          `https://kopje.test/ap/users/${name}`,
          name,
        );
        sql.exec(
          `INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'k')`,
          id,
          `${name}@example.com`,
        );
      }
      for (const [id, name] of [
        [BOB, "bob"],
        [CAROL, "carol"],
      ]) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain, inbox_url) VALUES (?, ?, ?, 'far.example', 'https://far.example/inbox')",
          id,
          `https://far.example/users/${name}`,
          name,
        );
      }
      for (const [id, follower, followState, followUri] of [
        [1, CAROL, "accepted", SHARED],
        [10, VIEWER, "accepted", SHARED],
        [2, OTHER, "pending", SHARED],
        [20, L3, "pending", null],
        [30, L4, "pending", NUL],
      ] as const) {
        sql.exec(
          "INSERT INTO follows (id, account_id, target_account_id, state, uri) VALUES (?, ?, ?, ?, ?)",
          id,
          follower,
          BOB,
          followState,
          followUri,
        );
      }
      const run = WITNESS.measure(state, {
        statistics,
        expected: ["a099efaec4b6c8dd"],
        populations: {},
        run: (view, transact) =>
          receiveActivity.run(
            view,
            {
              now: NOW,
              storeNow: NOW,
              origin: LOCAL,
              actorUri: BOB_URI,
              actor: null,
              actorRevision: null,
              activity: {
                type: "Accept",
                id: `${BOB_URI}#accept`,
                object: { id: uri, type: "Follow", actor: null, object: BOB_URI },
              },
            },
            transact,
          ),
      });
      const follows = sql
        .exec<{ id: number; state: string }>("SELECT id, state FROM follows ORDER BY id")
        .toArray()
        .map(({ id, state }) => [id, state]);
      return { run, follows };
    });
  }

  it("is main's audited statement", async () => {
    await WITNESS.expectAudited();
  });

  it.each(STATISTICS)("%s statistics: the oldest local follow carrying the id, byte for byte", async (statistics) => {
    const shared = await accepted(statistics, SHARED);
    expect(shared.run.result).toMatchObject({ applied: true, reason: "follow-accepted" });
    expect(shared.follows).toEqual([
      [1, "accepted"],
      [2, "accepted"],
      [10, "accepted"],
      [20, "pending"],
      [30, "pending"],
    ]);
    expectBeside(statistics, shared.run);
    expect(shared.run.sides[0]!.mine.result).toEqual([{ id: "2", follower: OTHER }]);

    const nul = await accepted(statistics, NUL);
    expect(nul.follows).toEqual([
      [1, "accepted"],
      [2, "pending"],
      [10, "accepted"],
      [20, "pending"],
      [30, "accepted"],
    ]);
    expectBeside(statistics, nul.run);
    expect(nul.run.sides[0]!.mine.result).toEqual([{ id: "30", follower: L4 }]);

    // An id no follow carries: none, the one without an id included.
    const unknown = await accepted(statistics, `${BOB_URI}#unknown`);
    expect(unknown.run.result).toMatchObject({ applied: false, reason: "unknown-follow" });
    expect(unknown.follows).toEqual([
      [1, "accepted"],
      [2, "pending"],
      [10, "accepted"],
      [20, "pending"],
      [30, "pending"],
    ]);
    expectBeside(statistics, unknown.run);
    expect(unknown.run.sides[0]!.mine.result).toEqual([]);
  });
});

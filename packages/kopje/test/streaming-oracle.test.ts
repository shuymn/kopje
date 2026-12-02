import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import type { Page, PageQuery } from "../src/domain/accounts";
import { addToConversation, type Conversation, listConversations } from "../src/domain/conversations";
import { listNotifications, type Notification } from "../src/domain/notifications";
import type { Status } from "../src/domain/status-presenter";
import { streamUnit } from "../src/domain/streaming";
import { homeTimeline, listTimeline, publicTimeline, tagTimeline } from "../src/domain/timelines";
import type { StoreStub } from "../src/platform/store-client";
import type { StoreOperation } from "../src/platform/store-kernel";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { accountId, listId, runs, statusId, type World, worldArb, writeWorld } from "./policy-world";

// R33's oracle for the `user` stream's statuses (docs/visibility.md): on
// generated worlds (test/policy-world.ts), for every local viewer and every status, the streaming unit (streamUnit,
// with its narrowed reads) agrees with the references it stands for, read in full by the REST reads:
//   - `update` on `user`: home positioned at the status (the read with max_id just above it and limit 1);
//   - `status.update` on `user`: home positioned at it, or, with a notification scope, the mention reference (the
//     viewer's notifications of type mention, listed in full, hold one of the status);
//   - `status.update` on `user:notification`: the mention reference alone;
//   - `update` and `status.update` on each `public*` stream and on `hashtag` and `hashtag:local` (#cats): the public or
//     the hashtag's timeline positioned at the status, less a status that mentions (not silently) an account the
//     viewer blocks or mutes (the streams' per-connection filter, read here from the world's own rows).
// Then the window cases: what positioned membership means for home's followed-hashtag windows, which a page read from
// the top cuts at streamWindow candidates (the documented difference).

const CASES = 40;
const PRESENT = { origin: "https://kopje.test" };

// The tokens of each local account: every scope, statuses only, notifications only.
const SCOPES = { read: "read", statuses: "read:statuses", notifications: "read:notifications" } as const;
type Grant = keyof typeof SCOPES;
type Needs = { statuses: boolean; notifications: boolean };
const tokenOf = (x: number, grant: Grant) => `stream-oracle-${grant}-${x}`;
const STATUSES: Needs = { statuses: true, notifications: false };
const NOTIFICATIONS: Needs = { statuses: false, notifications: true };
const BOTH: Needs = { statuses: true, notifications: true };
const GRANTED: Record<Grant, Needs> = { read: BOTH, statuses: STATUSES, notifications: NOTIFICATIONS };

// A world; for each mention of a local account in an original, whether its notification was filtered; and the seed
// of the units' shapes.
type Case = { world: World; filtered: boolean[]; shapes: number };

const caseArb: fc.Arbitrary<Case> = fc.record({
  world: worldArb,
  filtered: fc.array(fc.boolean(), { maxLength: 64 }),
  shapes: fc.nat(),
});

// The tokens a unit is made for: each grant alone twice as often as each pair or all three, since a wider unit
// satisfies a gate (a notification scope, a list, a feed) that one token alone must not need.
const TOKEN_SETS: readonly (readonly Grant[])[] = [
  ["read"],
  ["read"],
  ["statuses"],
  ["statuses"],
  ["notifications"],
  ["notifications"],
  ["read", "statuses"],
  ["read", "notifications"],
  ["statuses", "notifications"],
  ["read", "statuses", "notifications"],
];

// 32 bits mixed from the values (murmur3's finalizer on each).
function mix(...values: number[]): number {
  let h = 0x9e3779b9;
  for (const value of values) {
    h = Math.imul(h ^ value, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return h >>> 0;
}

// The items whose bit is set in mask, or all of them for an empty mask.
const pick = <T>(items: readonly T[], mask: number): T[] =>
  mask === 0 ? [...items] : items.filter((_, i) => ((mask >>> i) & 1) === 1);

// The `public*` streams with their timelines, and the hashtag streams of the world's hashtag.
const PUBLIC_FEEDS = [
  ["public", { local: false, remote: false, onlyMedia: false }],
  ["public:local", { local: true, remote: false, onlyMedia: false }],
  ["public:remote", { local: false, remote: true, onlyMedia: false }],
  ["public:media", { local: false, remote: false, onlyMedia: true }],
  ["public:local:media", { local: true, remote: false, onlyMedia: true }],
  ["public:remote:media", { local: false, remote: true, onlyMedia: true }],
] as const;
const HASHTAG_FEEDS = [
  ["hashtag:cats", false],
  ["hashtag:local:cats", true],
] as const;
// The feed keys as the hub names them in a unit: sorted (src/stream-hub.ts #units).
const FEED_KEYS: string[] = [...PUBLIC_FEEDS.map(([key]) => key), ...HASHTAG_FEEDS.map(([key]) => key)].toSorted();

// Each feed key with the broader feed that holds whatever it holds: media within its feed, local or remote within
// public, the local hashtag within the hashtag.
const BROADER: Record<string, string> = {
  "public:media": "public",
  "public:local:media": "public:local",
  "public:remote:media": "public:remote",
  "public:local": "public",
  "public:remote": "public",
  "hashtag:local:cats": "hashtag:cats",
};

// Values compared by their structure: object keys in any order, arrays in theirs.
const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b)))
      : v,
  );

// The one-token units the coverage requires: sent with no list or feed named (bare), naming the lists, or naming the
// feeds; and naming one list or feed key whose reference leaves out a status a near reference holds (home, the broader
// feed), sent nothing on it.
const SINGLETONS = [
  "status by statuses alone: bare",
  "status by statuses alone: lists",
  "status by statuses alone: feeds",
  "edit by statuses alone: bare",
  "edit by statuses alone: lists",
  "edit by statuses alone: feeds",
  "edit by notifications alone: bare",
  "status by statuses alone: a list without a home status",
  "status by statuses alone: a feed without its broader feed's status",
  "edit by statuses alone: a list without a home status",
  "edit by statuses alone: a feed without its broader feed's status",
];

function writeCase(sql: SqlStorage, { world, filtered }: Case): void {
  sql.exec("DELETE FROM oauth_tokens");
  sql.exec("DELETE FROM media_attachments");
  writeWorld(sql, world);
  // Media: an attachment shown on every third original, and one not shown (an edit removed it) on the next.
  world.statuses.forEach((status, s) => {
    if (status.reblogOf === null && s % 3 !== 2) {
      sql.exec(
        "INSERT INTO media_attachments (id, account_id, status_id, type, url, shown) VALUES (?, ?, ?, 'image', 'https://kopje.test/m', ?)",
        String(BigInt(statusId(s)) + 1n),
        accountId(status.author),
        statusId(s),
        s % 3 === 0 ? 1 : 0,
      );
    }
  });
  // Arrived as published: inside the real-time window.
  sql.exec("UPDATE statuses SET created_at = published_at");
  world.accounts.forEach((account, x) => {
    if (account.local) {
      for (const [grant, scopes] of Object.entries(SCOPES)) {
        sql.exec(
          "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'oracle', ?, ?)",
          tokenOf(x, grant as Grant),
          accountId(x),
          scopes,
        );
      }
    }
  });
  // The mention notifications notify would have written: each local account an original mentions (not silently),
  // from its author, some filtered by the recipient's policy.
  let n = 0;
  world.statuses.forEach((status, s) => {
    if (status.reblogOf !== null) {
      return;
    }
    for (const mention of status.mentions) {
      if (!world.accounts[mention.account]?.local || mention.silent || mention.account === status.author) {
        continue;
      }
      sql.exec(
        `INSERT OR IGNORE INTO notifications (account_id, type, from_account_id, status_id, filtered)
				VALUES (?, 'mention', ?, ?, ?)`,
        accountId(mention.account),
        accountId(status.author),
        statusId(s),
        filtered[n++ % Math.max(filtered.length, 1)] === true ? 1 : 0,
      );
    }
  });
}

function ok<T>(result: unknown, what: string): T {
  const authorized = result as { status: string; value?: T };
  if (authorized.status !== "ok") {
    throw new Error(`${what}: ${authorized.status}`);
  }
  return authorized.value as T;
}

// What the shown rows covered, over every case, so the property cannot pass by showing nothing.
const shown = new Set<string>();

function check(sql: SqlStorage, c: Case): string[] {
  writeCase(sql, c);
  const { world } = c;
  const now = Date.parse(world.now);
  const problems: string[] = [];
  const run = <T>(operation: StoreOperation<never, unknown>, input: unknown) => operation.run(sql, input as never) as T;
  world.accounts.forEach((account, viewer) => {
    if (!account.local || account.suspended) {
      return;
    }
    const credential = { tokenHash: tokenOf(viewer, "read"), scope: "read", now } as const;
    // The mention reference, read in full: the statuses of the viewer's listed mention notifications.
    const mentioned = new Set<string>();
    for (let page: PageQuery = { limit: 40 }; ;) {
      const listed = ok<Page<Notification>>(
        run(listNotifications, {
          credential,
          page,
          types: ["mention"],
          excludeTypes: [],
          accountId: null,
          includeFiltered: false,
          present: PRESENT,
        }),
        "notifications",
      );
      for (const notification of listed.items) {
        if (notification.status !== null && notification.status !== undefined) {
          mentioned.add(notification.status.id);
        }
      }
      if (listed.items.length < 40 || listed.oldest === null) {
        break;
      }
      page = { limit: 40, maxId: listed.oldest };
    }
    world.statuses.forEach((_, s) => {
      const id = statusId(s);
      const at = { limit: 1, maxId: String(BigInt(id) + 1n) };
      // Every list of the world, the viewer's or another owner's, by its read positioned at the status.
      const lists = world.lists.map((_list, l) => listId(l));
      const listed = lists.filter(
        (list) =>
          ok<Page<Status> | null>(run(listTimeline, { credential, id: list, page: at, present: PRESENT }), "list")
            ?.items[0]?.id === id,
      );
      const positioned =
        ok<Page<Status>>(run(homeTimeline, { credential, page: at, present: PRESENT }), "home").items[0]?.id === id;
      const mention = mentioned.has(id);
      // The feeds: each timeline positioned at the status, less the per-connection filter.
      const filteredOut =
        sql
          .exec(
            `SELECT 1 FROM status_mentions m WHERE m.status_id = ?1 AND m.silent = 0
							AND (m.account_id IN (SELECT target_account_id FROM blocks WHERE account_id = ?2)
								OR m.account_id IN (SELECT target_account_id FROM mutes WHERE account_id = ?2
									AND (expires_at IS NULL OR expires_at > ?3)))`,
            id,
            accountId(viewer),
            world.now,
          )
          .toArray().length > 0;
      const feeds = [
        ...PUBLIC_FEEDS.map(([key, feed]) => {
          const page = ok<Page<Status>>(
            run(publicTimeline, { credential, now, page: at, ...feed, present: PRESENT }),
            key,
          );
          return [key, page.items[0]?.id === id] as const;
        }),
        ...HASHTAG_FEEDS.map(([key, local]) => {
          const page = ok<Page<Status>>(
            run(tagTimeline, {
              credential,
              now,
              page: at,
              tag: "cats",
              any: [],
              all: [],
              none: [],
              local,
              remote: false,
              onlyMedia: false,
              present: PRESENT,
            }),
            key,
          );
          return [key, page.items[0]?.id === id] as const;
        }),
      ];
      const fedKeys = new Set<string>(feeds.flatMap(([key, found]) => (found && !filteredOut ? [key] : [])));
      // A unit carries each stream once, with what it needs (the hub sends a socket the first target it finds), and
      // grants each of its tokens its scopes; each token is then sent the streams its references hold.
      const checkUnit = (kind: string, grants: readonly Grant[], unitLists: string[], unitFeeds: string[]) => {
        const made = run<{ streams: { stream: string; needs: Needs }[]; grants: Record<string, Needs> }>(streamUnit, {
          kind,
          subject: id,
          accountId: accountId(viewer),
          tokenHashes: grants.map((grant) => tokenOf(viewer, grant)),
          lists: unitLists,
          feeds: unitFeeds,
          now,
        });
        const where = `${kind} [${grants.join(" ")}] lists [${unitLists.join(" ")}] feeds [${unitFeeds.join(" ")}] ${world.accounts[viewer]?.name} ${world.statuses[s]?.name}`;
        const expectedGrants = Object.fromEntries(grants.map((grant) => [tokenOf(viewer, grant), GRANTED[grant]]));
        if (canonical(made.grants) !== canonical(expectedGrants)) {
          problems.push(
            `${where}: grants ${JSON.stringify(made.grants)}, the tokens ${JSON.stringify(expectedGrants)}`,
          );
        }
        // The edit's mention reference counts when a token of the unit holds a notification scope.
        const mentionRead = kind === "edit" && mention && grants.some((grant) => GRANTED[grant].notifications);
        const scoped = [
          ...unitLists.filter((list) => listed.includes(list)).map((list) => `list:${list}`),
          ...unitFeeds.filter((key) => fedKeys.has(key)),
        ];
        const targets = [
          ...(positioned
            ? [{ stream: "user", needs: STATUSES }]
            : mentionRead
              ? [{ stream: "user", needs: BOTH }]
              : []),
          ...(mentionRead ? [{ stream: "user:notification", needs: NOTIFICATIONS }] : []),
          ...scoped.map((stream) => ({ stream, needs: STATUSES })),
        ];
        if (canonical(made.streams) !== canonical(targets)) {
          problems.push(`${where}: targets ${JSON.stringify(made.streams)}, the references ${JSON.stringify(targets)}`);
        }
        const reference: Record<Grant, string[]> = {
          statuses: [...(positioned ? ["user"] : []), ...scoped],
          read:
            kind === "edit"
              ? [...(positioned || mention ? ["user"] : []), ...(mention ? ["user:notification"] : []), ...scoped]
              : [...(positioned ? ["user"] : []), ...scoped],
          notifications: kind === "edit" && mention ? ["user:notification"] : [],
        };
        for (const grant of grants) {
          // The hub's per-socket choice (src/stream-hub.ts #unit): each target, if granted.
          const granted = made.grants[tokenOf(viewer, grant)];
          const sent = made.streams
            .filter(
              ({ needs }) =>
                granted !== undefined &&
                (!needs.statuses || granted.statuses) &&
                (!needs.notifications || granted.notifications),
            )
            .map(({ stream }) => stream);
          if (JSON.stringify(sent) !== JSON.stringify(reference[grant])) {
            problems.push(
              `${where}: ${grant} sent [${sent.join(" ")}], the references [${reference[grant].join(" ")}]`,
            );
          }
        }
      };
      const allLists = lists.toSorted();
      for (const [k, kind] of (["status", "edit"] as const).entries()) {
        // One unit of a shape drawn from the case: a non-empty set of the viewer's tokens, any of the world's lists (the
        // viewer's or another owner's) and any of the feeds, sorted as the hub names them.
        const bits = mix(c.shapes, viewer, s, k);
        const more = mix(bits);
        checkUnit(
          kind,
          TOKEN_SETS[bits % TOKEN_SETS.length]!,
          (more & 1) === 0 ? [] : pick(allLists, (more >>> 1) & 0xf),
          ((more >>> 5) & 1) === 0 ? [] : pick(FEED_KEYS, (more >>> 6) & 0xff),
        );
        // And, where a reference holds the status, the one-token units that must deliver it alone: no wider unit's
        // notification scope, list or feed may be what lets it through.
        if (positioned) {
          checkUnit(kind, ["statuses"], [], []);
          shown.add(`${kind} by statuses alone: bare`);
        }
        if (listed.length > 0) {
          checkUnit(kind, ["statuses"], allLists, []);
          shown.add(`${kind} by statuses alone: lists`);
        }
        if (fedKeys.size > 0) {
          checkUnit(kind, ["statuses"], [], FEED_KEYS);
          shown.add(`${kind} by statuses alone: feeds`);
        }
        if (kind === "edit" && mention) {
          checkUnit(kind, ["notifications"], [], []);
          shown.add("edit by notifications alone: bare");
        }
        // And one list or feed key alone where its reference leaves out what a near reference holds: a unit naming
        // only it may not fall back on the near one.
        if (positioned) {
          for (const list of allLists.filter((list) => !listed.includes(list))) {
            checkUnit(kind, ["statuses"], [list], []);
            shown.add(`${kind} by statuses alone: a list without a home status`);
          }
        }
        for (const [key, found] of feeds) {
          if (!found && feeds.some(([broader, holds]) => broader === BROADER[key] && holds)) {
            checkUnit(kind, ["statuses"], [], [key]);
            shown.add(`${kind} by statuses alone: a feed without its broader feed's status`);
          }
        }
      }
      if (listed.length > 0) {
        shown.add("list");
      }
      if (positioned) {
        shown.add("home");
      }
      if (mention && !positioned) {
        shown.add("mention only");
      }
      for (const [key, found] of feeds) {
        if (found) {
          shown.add(filteredOut ? "feed filtered" : key);
        }
      }
    });
  });
  return problems;
}

describe("R33: the streamed statuses agree with their references (user, lists, public and hashtag)", () => {
  let store: StoreStub;
  beforeAll(async () => {
    store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
      state.storage.sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('oracle', 'secret', 'oracle', 'urn:ietf:wg:oauth:2.0:oob', 'read')",
      );
    });
  });

  it("home positioned at the status, and the mention reference under a notification scope", async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const problems = await runInDurableObject(store, (_instance, state) => check(state.storage.sql, c));
        expect(problems).toEqual([]);
      }),
      runs(CASES, 20261017),
    );
    expect([...shown].toSorted()).toEqual(
      [
        "feed filtered",
        "hashtag:cats",
        "hashtag:local:cats",
        "home",
        "list",
        "mention only",
        ...PUBLIC_FEEDS.map(([key]) => key),
        ...SINGLETONS,
      ].toSorted(),
    );
  }, 240_000);
});

// Home's followed-hashtag windows (timelines.ts homeWindow, windows.ts streamWindow): a page from the top inspects 40
// of a hashtag's public statuses from its cursor (for a page of 20), so a status behind 40 or more newer ones the
// viewer's home hides is left out of it; positioned at the status, it heads its window and is sent, as max_id paging
// shows it.
describe("R33: positioned membership and the followed-hashtag windows", () => {
  const VIEWER = "100000000000000001";
  const AUTHOR = "100000000000000002";
  const HIDDEN = "100000000000000003";
  const TOKEN = "stream-window";

  // The viewer follows #cats and nobody; the author's public #cats status S is below `hidden` newer #cats statuses of
  // an account the viewer blocks.
  async function world(hidden: number, follows = true): Promise<{ store: StoreStub; s: string }> {
    const store = await migratedStore();
    const s = "300000000000000000";
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const at = new Date(NOW).toISOString();
      sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
      for (const [id, name, domain] of [
        [VIEWER, "viewer", null],
        [AUTHOR, "author", "far.example"],
        [HIDDEN, "hidden", "far.example"],
      ] as const) {
        sql.exec(
          "INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ?, ?)",
          id,
          `https://${domain ?? "kopje.test"}/users/${name}`,
          name,
          domain,
        );
      }
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, 'viewer@example.com', X'00', X'00', 'test')",
        VIEWER,
      );
      sql.exec("INSERT INTO blocks (account_id, target_account_id) VALUES (?, ?)", VIEWER, HIDDEN);
      if (follows) {
        sql.exec("INSERT INTO tag_follows (account_id, name) VALUES (?, 'cats')", VIEWER);
      }
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, created_at)
				VALUES (?, 'https://far.example/objects/s', ?, 'public', '<p>s</p>', ?, ?)`,
        s,
        AUTHOR,
        at,
        at,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
				INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, created_at)
				SELECT CAST(300000000000000000 + i AS TEXT), 'https://far.example/objects/h' || i, ?2, 'public', '<p>h</p>', ?3, ?3
				FROM n WHERE ?1 > 0`,
        hidden,
        HIDDEN,
        at,
      );
      sql.exec("INSERT INTO status_tags (status_id, name, public) SELECT id, 'cats', 1 FROM statuses");
      sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('window', 'secret', 'window', 'urn:ietf:wg:oauth:2.0:oob', 'read')",
      );
      sql.exec(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'window', ?, 'read')",
        TOKEN,
        VIEWER,
      );
    });
    return { store, s };
  }

  async function home(store: StoreStub, page: PageQuery): Promise<string[]> {
    return runInDurableObject(store, (_instance, state) =>
      ok<Page<Status>>(
        homeTimeline.run(state.storage.sql, {
          credential: { tokenHash: TOKEN, scope: "read", now: NOW },
          page,
          present: PRESENT,
        }),
        "home",
      ).items.map((status) => status.id),
    );
  }

  async function streamed(store: StoreStub, s: string): Promise<string> {
    return runInDurableObject(
      store,
      (_instance, state) =>
        streamUnit.run(state.storage.sql, {
          kind: "status",
          subject: s,
          accountId: VIEWER,
          tokenHashes: [TOKEN],
          now: NOW,
        }).event,
    );
  }

  const justAbove = (id: string) => String(BigInt(id) + 1n);
  const justBelow = (id: string) => String(BigInt(id) - 1n);

  it("sends S behind 41 newer hidden posts, which a page from the top leaves out", async () => {
    const { store, s } = await world(41);
    expect(await home(store, { limit: 20 })).toEqual([]);
    expect(await home(store, { limit: 1, maxId: justAbove(s) })).toEqual([s]);
    expect(await streamed(store, s)).toBe("update");
  });

  it("sends S at the 40th candidate, which a page from the top shows too", async () => {
    const { store, s } = await world(39);
    expect(await home(store, { limit: 20 })).toEqual([s]);
    expect(await streamed(store, s)).toBe("update");
  });

  it("agrees with ascending min_id paging from just below S", async () => {
    const { store, s } = await world(41);
    expect(await home(store, { limit: 1, minId: justBelow(s) })).toEqual([s]);
    expect(await streamed(store, s)).toBe("update");
  });

  it("sends nothing to an empty home", async () => {
    const { store, s } = await world(0, false);
    expect(await home(store, { limit: 20 })).toEqual([]);
    expect(await home(store, { limit: 1, maxId: justAbove(s) })).toEqual([]);
    expect(await streamed(store, s)).toBe("");
  });
});

// The conversation oracle: `conversation` on `direct` for (V, C) is sent exactly when C is in V's relation,
// with V's presentation of it: compared against V's whole conversation list read in one page, never against a status
// position. The world's direct originals join the conversations of their local author and mentioned local accounts,
// as storing them and notifying the mentions does.
describe("R33: the streamed conversation agrees with the conversation relation", () => {
  let store: StoreStub;
  beforeAll(async () => {
    store = await migratedStore();
    await runInDurableObject(store, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
      state.storage.sql.exec(
        "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('oracle', 'secret', 'oracle', 'urn:ietf:wg:oauth:2.0:oob', 'read')",
      );
    });
  });

  function checkConversations(sql: SqlStorage, c: Case): string[] {
    writeCase(sql, c);
    const { world } = c;
    const db = new Db(sql);
    world.statuses.forEach((status, s) => {
      if (status.reblogOf !== null || status.visibility !== "direct") {
        return;
      }
      for (const x of new Set([status.author, ...status.mentions.map((m) => m.account)])) {
        if (world.accounts[x]?.local) {
          addToConversation(db, accountId(x), statusId(s));
        }
      }
    });
    const all = sql.exec<{ id: string }>("SELECT CAST(id AS TEXT) AS id FROM conversations ORDER BY id").toArray();
    const now = Date.parse(world.now);
    const problems: string[] = [];
    world.accounts.forEach((account, viewer) => {
      if (!account.local || account.suspended) {
        return;
      }
      const credential = { tokenHash: tokenOf(viewer, "read"), scope: "read", now } as const;
      const listed = new Map(
        ok<Page<Conversation>>(
          listConversations.run(sql, { credential, page: { limit: 1000 }, present: PRESENT }),
          "conversations",
        ).items.map((conversation) => [conversation.id, conversation]),
      );
      for (const { id } of all) {
        const made = streamUnit.run(sql, {
          kind: "conversation",
          subject: id,
          accountId: accountId(viewer),
          tokenHashes: [tokenOf(viewer, "statuses")],
          now,
        });
        const expected = listed.get(id);
        const actual = made.event === "conversation" ? made.payload : undefined;
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          problems.push(
            `conversation ${id} for ${account.name}: sent ${JSON.stringify(actual)}, listed ${JSON.stringify(expected)}`,
          );
        }
        if (expected !== undefined) {
          shownConversations.add(expected.last_status === null ? "hidden last status" : "shown");
        }
      }
    });
    return problems;
  }

  const shownConversations = new Set<string>();

  it("sends a conversation to its owner alone, as the owner's list presents it", async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async (c) => {
        const problems = await runInDurableObject(store, (_instance, state) =>
          checkConversations(state.storage.sql, c),
        );
        expect(problems).toEqual([]);
      }),
      runs(CASES, 20261017),
    );
    expect(shownConversations.has("shown")).toBe(true);
  }, 120_000);

  it("returns each of two conversations sharing a last status alone", async () => {
    const problems = await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const world = fc.sample(worldArb, { numRuns: 1, seed: 7 })[0]!;
      writeCase(sql, { world, filtered: [], shapes: 0 });
      const owner = world.accounts.findIndex((account) => account.local && !account.suspended);
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
				VALUES ('290000000000000000', 'https://kopje.test/ap/o/shared', ?, 'direct', '<p>x</p>', ?)`,
        accountId(owner),
        world.now,
      );
      const ids = ["a", "b"].map(
        (participant) =>
          sql
            .exec<{ id: string }>(
              `INSERT INTO conversations (account_id, thread, participants, last_status_id, unread)
							VALUES (?, 'shared', ?, '290000000000000000', 1) RETURNING CAST(id AS TEXT) AS id`,
              accountId(owner),
              JSON.stringify([participant === "a" ? accountId(owner) : "199999999999999999"]),
            )
            .one().id,
      );
      return ids.map(
        (id) =>
          (
            streamUnit.run(sql, {
              kind: "conversation",
              subject: id,
              accountId: accountId(owner),
              tokenHashes: [tokenOf(owner, "read")],
              now: Date.parse(world.now),
            }).payload as Conversation
          ).id === id,
      );
    });
    expect(problems).toEqual([true, true]);
  });
});

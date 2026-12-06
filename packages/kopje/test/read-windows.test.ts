import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { listFollowRequests, listFollows, type Page, type PageQuery } from "../src/domain/accounts";
import { MAX_BLOCK_LABELS } from "../src/domain/audience";
import { listEndorsements } from "../src/domain/endorsements";
import { listAccounts } from "../src/domain/lists";
import { getOutbox } from "../src/domain/local-notes";
import { listGroupedNotifications, notificationGroupAccounts } from "../src/domain/notification-groups";
import { getNotificationPolicy, listNotificationRequests } from "../src/domain/notification-requests";
import { listNotifications } from "../src/domain/notifications";
import { interactors } from "../src/domain/statuses";
import {
  accountStatuses,
  bookmarks,
  favourites,
  homeTimeline,
  listTimeline,
  publicTimeline,
  tagTimeline,
} from "../src/domain/timelines";
import type { Paging } from "../src/domain/web-pages/paging";
import { webProfilePage } from "../src/domain/web-pages/profile";
import { readWindow, streamWindow } from "../src/domain/windows";
import type { StoreStub } from "../src/platform/store-client";
import type { StoreOperation } from "../src/platform/store-kernel";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { type GrownRead, grownReads, rowsRead } from "./read-helpers";
import { olderOf, postsTab } from "./web-helpers";

// Candidate windows (src/domain/windows.ts, docs/visibility.md "Read bounds", RES-7): a dense hidden range costs a
// window per request, not its length. With `privates`, LOCAL's private statuses never supply a cursor.

const PRESENT = { origin: "https://kopje.test" };
const PAGE = { limit: 20 };
const ALLOWANCE = 10;
// The rows a read may cost when an instance domain block hides its range, as a multiple of a deletion's (below).
const DOMAIN_BUDGET = 3;
const TOKEN = "read-windows-token";
const credential = { tokenHash: TOKEN, scope: "read", now: NOW } as const;

const VIEWER = "900000000000000001";
const FRIEND = "900000000000000002";
const GHOST = "900000000000000003";
const BLOCKED = "900000000000000004";
const DOMAINED = "900000000000000005";
const LOCAL = "900000000000000006";
const LIST = "900000000000000007";
// The list whose members are read: its timeline would read a stream per member (the owner's own choice, not a range).
const MEMBERS = "900000000000000008";
// Enough that the few hidden rows and these fill every window (readWindow: 60, or 63 for the outbox's 21).
const OLDER = 50;
const id = (base: bigint, i: number) => String(base + BigInt(i));
const VISIBLE_ACCOUNT = 910000000000000000n;
const GONE_ACCOUNT = 920000000000000000n;
const NEWER_ACCOUNT = 930000000000000000n;
const MUTED_ACCOUNT = 940000000000000000n;
const FRIEND_OLDER = 700000000000000000n;
const LOCAL_OLDER = 600000000000000000n;
// GHOST's statuses are the newest of the hidden public ones, so both worlds' public windows start with them.
const GHOST_STATUS = 840000000000000000n;
const FRIEND_BOOST = 810000000000000000n;
const BLOCKED_STATUS = 820000000000000000n;
const DOMAINED_STATUS = 830000000000000000n;
const LOCAL_PRIVATE = 850000000000000000n;
const LOCAL_BOOST = 860000000000000000n;
const BOOST_OLDER = 750000000000000000n;
const BOOST_HIDDEN = 760000000000000000n;
const BOOST_NEWER = 897000000000000000n;
const FRIEND_NEWER = 890000000000000000n;
const LOCAL_NEWER = 895000000000000000n;

// GHOST is stored on ghost.example with its actor id on free.example; GONE_i alternate keys likewise (R38).
type HiddenBy = "deleting" | "domain";

async function world(
  hidden: number,
  newer = 0,
  privates = 0,
  by: HiddenBy = "deleting",
  labels?: number,
): Promise<StoreStub> {
  const store = await migratedStore();
  await runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    const at = new Date(NOW).toISOString();
    sql.exec("INSERT INTO instance_settings (name, value) VALUES ('domain', 'kopje.test')");
    const remote = (account: string, name: string, domain: string, deleting = false) =>
      sql.exec(
        "INSERT INTO accounts (id, uri, username, domain, deleted_at) VALUES (?, ?, ?, ?, ?)",
        account,
        `https://${domain}/users/${name}`,
        name,
        domain,
        deleting ? at : null,
      );
    const local = (account: string, name: string) => {
      sql.exec(
        "INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)",
        account,
        `https://kopje.test/ap/users/${name}`,
        name,
      );
      sql.exec(
        "INSERT INTO local_accounts (account_id, email, privkey, privkey_salt, pubkey) VALUES (?, ?, X'00', X'00', 'test')",
        account,
        `${name}@example.com`,
      );
    };
    const each = (count: number, base: bigint, query: string, ...params: SqlStorageValue[]) =>
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1) ${query}`,
        count,
        String(base),
        ...params,
      );
    const accounts = (base: bigint, count: number, domain: string, deleting: boolean) =>
      each(
        count,
        base,
        `INSERT INTO accounts (id, uri, username, domain, deleted_at)
				SELECT CAST(?2 + i AS TEXT), 'https://' || ?3 || '/users/a' || (?2 + i), 'a' || (?2 + i), ?3, ?4 FROM n WHERE ?1 > 0`,
        domain,
        deleting ? at : null,
      );
    const statuses = (
      base: bigint,
      count: number,
      author: string,
      visibility: string,
      reblogOf: bigint | null = null,
    ) =>
      each(
        count,
        base,
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, reblog_of_id)
				SELECT CAST(?2 + i AS TEXT), 'https://example.test/objects/' || (?2 + i), ?3, ?4,
					CASE WHEN ?6 IS NULL THEN '<p>#cats</p>' ELSE '' END, ?5,
					CASE WHEN ?6 IS NULL THEN NULL ELSE CAST(?6 + i AS TEXT) END
				FROM n WHERE ?1 > 0`,
        author,
        visibility,
        at,
        reblogOf === null ? null : String(reblogOf),
      );
    const tagged = (base: bigint, count: number) =>
      each(
        count,
        base,
        `INSERT INTO status_tags (status_id, name, public) SELECT CAST(?2 + i AS TEXT), 'cats', 1 FROM n WHERE ?1 > 0`,
      );
    const edges = (base: bigint, count: number, from: string) => {
      for (const table of ["favourites", "bookmarks"]) {
        each(
          count,
          base,
          `INSERT INTO ${table} (account_id, status_id) SELECT ?3, CAST(?2 + i AS TEXT) FROM n WHERE ?1 > 0`,
          VIEWER,
        );
      }
      each(
        count,
        base,
        `INSERT INTO notifications (account_id, type, from_account_id, status_id)
				SELECT ?3, 'mention', ?4, CAST(?2 + i AS TEXT) FROM n WHERE ?1 > 0`,
        VIEWER,
        from,
      );
    };
    const toAccounts = (base: bigint, count: number) => {
      each(
        count,
        base,
        `INSERT INTO notification_requests (account_id, from_account_id) SELECT ?3, CAST(?2 + i AS TEXT) FROM n WHERE ?1 > 0`,
        VIEWER,
      );
      each(
        count,
        base,
        `INSERT INTO list_accounts (list_id, account_id) SELECT ?3, CAST(?2 + i AS TEXT) FROM n WHERE ?1 > 0`,
        MEMBERS,
      );
      each(
        count,
        base,
        `INSERT INTO account_pins (account_id, target_account_id) SELECT ?3, CAST(?2 + i AS TEXT) FROM n WHERE ?1 > 0`,
        VIEWER,
      );
      each(
        count,
        base,
        `INSERT INTO favourites (account_id, status_id) SELECT CAST(?2 + i AS TEXT), ?3 FROM n WHERE ?1 > 0`,
        id(FRIEND_OLDER, 0),
      );
      each(
        count,
        base,
        `INSERT INTO follows (account_id, target_account_id, state) SELECT CAST(?2 + i AS TEXT), ?3, 'pending' FROM n
				WHERE ?1 > 0`,
        VIEWER,
      );
    };
    const followers = (base: bigint, count: number, boosts: bigint) => {
      each(
        count,
        base,
        `INSERT INTO follows (account_id, target_account_id, state) SELECT CAST(?2 + i AS TEXT), ?3, 'accepted' FROM n
				WHERE ?1 > 0`,
        FRIEND,
      );
      each(
        count,
        base,
        `INSERT INTO follows (account_id, target_account_id, state) SELECT ?3, CAST(?2 + i AS TEXT), 'accepted' FROM n
				WHERE ?1 > 0`,
        FRIEND,
      );
      each(
        count,
        base,
        `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, reblog_of_id)
				SELECT CAST(?3 + i AS TEXT), 'https://example.test/boosts/' || (?3 + i), CAST(?2 + i AS TEXT), 'public', '', ?5, ?4
				FROM n WHERE ?1 > 0`,
        String(boosts),
        id(FRIEND_OLDER, 1),
        at,
      );
    };

    local(VIEWER, "viewer");
    local(LOCAL, "local");
    remote(FRIEND, "friend", "friend.example");
    remote(GHOST, "ghost", "ghost.example", by === "deleting");
    remote(BLOCKED, "blocked", "blocking.example");
    remote(DOMAINED, "domained", "blocked.example");
    sql.exec(
      "INSERT INTO oauth_clients (id, secret, name, redirect_uris, scopes) VALUES ('windows', 'secret', 'windows', 'urn:ietf:wg:oauth:2.0:oob', 'read')",
    );
    sql.exec(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'windows', ?, 'read')",
      TOKEN,
      VIEWER,
    );
    sql.exec("INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')", VIEWER, FRIEND);
    sql.exec("INSERT INTO blocks (account_id, target_account_id) VALUES (?, ?)", VIEWER, BLOCKED);
    sql.exec("INSERT INTO domain_blocks (account_id, domain) VALUES (?, 'blocked.example')", VIEWER);
    sql.exec(
      "INSERT INTO lists (id, account_id, title, replies_policy) VALUES (?, ?, 'friends', 'followed')",
      LIST,
      VIEWER,
    );
    sql.exec("INSERT INTO list_accounts (list_id, account_id) VALUES (?, ?)", LIST, FRIEND);
    sql.exec("INSERT INTO lists (id, account_id, title) VALUES (?, ?, 'members')", MEMBERS, VIEWER);

    accounts(VISIBLE_ACCOUNT, OLDER, "visible.example", false);
    if (by === "deleting") {
      accounts(GONE_ACCOUNT, hidden, "gone.example", true);
    } else {
      const prefix = (name: string) =>
        labels === undefined ? "" : `${Array.from({ length: labels - 2 }, (_, k) => `${name}${k}`).join(".")}.`;
      sql.exec(
        "UPDATE accounts SET domain = ?2 || domain, uri = 'https://' || ?3 || 'free.example/users/ghost' WHERE id = ?1",
        GHOST,
        prefix("k"),
        prefix("h"),
      );
      sql.exec(
        "UPDATE accounts SET domain = ?2 || domain, uri = 'https://' || ?3 || 'friend.example/users/friend' WHERE id = ?1",
        FRIEND,
        prefix("k"),
        prefix("h"),
      );
      each(
        hidden,
        GONE_ACCOUNT,
        `INSERT INTO accounts (id, uri, username, domain)
				SELECT CAST(?2 + i AS TEXT), 'https://' || ?4 || iif(i % 2 = 0, 'free.example', 'social.gone.example') ||
					'/users/a' || (?2 + i), 'a' || (?2 + i), ?3 || iif(i % 2 = 0, 'gone.example', 'free.example') FROM n WHERE ?1 > 0`,
        prefix("k"),
        prefix("h"),
      );
      for (const domain of ["gone.example", "ghost.example"]) {
        sql.exec(
          "INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at) VALUES (?, 'suspend', ?, ?)",
          domain,
          at,
          at,
        );
      }
    }
    accounts(NEWER_ACCOUNT, newer, "visible.example", false);
    accounts(MUTED_ACCOUNT, hidden, "muted.example", false);
    sql.exec(
      `INSERT INTO mutes (account_id, target_account_id)
			SELECT ?1, id FROM accounts WHERE id >= ?2 AND id < ?3`,
      VIEWER,
      String(MUTED_ACCOUNT),
      String(MUTED_ACCOUNT + 1000000n),
    );

    statuses(FRIEND_OLDER, OLDER, FRIEND, "public");
    tagged(FRIEND_OLDER, OLDER);
    statuses(LOCAL_OLDER, OLDER, LOCAL, "public");
    edges(FRIEND_OLDER, OLDER, FRIEND);
    toAccounts(VISIBLE_ACCOUNT, OLDER);
    followers(VISIBLE_ACCOUNT, OLDER, BOOST_OLDER);

    statuses(GHOST_STATUS, hidden, GHOST, "public");
    statuses(FRIEND_BOOST, hidden, FRIEND, "public", GHOST_STATUS);
    statuses(BLOCKED_STATUS, hidden, BLOCKED, "public");
    tagged(BLOCKED_STATUS, hidden);
    statuses(DOMAINED_STATUS, hidden, DOMAINED, "public");
    statuses(LOCAL_PRIVATE, privates, LOCAL, "private");
    statuses(LOCAL_BOOST, hidden, LOCAL, "public", GHOST_STATUS);
    edges(GHOST_STATUS, hidden, GHOST);
    toAccounts(GONE_ACCOUNT, hidden);
    followers(MUTED_ACCOUNT, hidden, BOOST_HIDDEN);

    statuses(FRIEND_NEWER, newer, FRIEND, "public");
    tagged(FRIEND_NEWER, newer);
    statuses(LOCAL_NEWER, newer, LOCAL, "public");
    edges(FRIEND_NEWER, newer, FRIEND);
    toAccounts(NEWER_ACCOUNT, newer);
    followers(NEWER_ACCOUNT, newer, BOOST_NEWER);
  });
  return store;
}

type Read = {
  name: string;
  operation: StoreOperation<never, unknown>;
  input: (page: PageQuery) => unknown;
  expected: (newer: number) => string[];
  key?: (item: { id: string }) => string;
  minId?: boolean;
  // At most: each window candidate by the accounts it is judged by, and the accounts the read itself names.
  evaluations: number;
};

// The accounts a candidate is judged by: a status by its author and, for a boost, its original's author; a
// notification by its sender and its status's; an account by itself.
const [BY_STATUS, BY_NOTIFICATION, BY_ACCOUNT] = [2, 1 + 2, 1];
const WINDOW = readWindow(PAGE.limit);
const STREAM = streamWindow(PAGE.limit);

const range = (base: bigint, count: number) => Array.from({ length: count }, (_, i) => id(base, count - 1 - i));
const friendStatuses = (newer: number) => [...range(FRIEND_NEWER, newer), ...range(FRIEND_OLDER, OLDER)];
const visibleAccounts = (newer: number) => [...range(NEWER_ACCOUNT, newer), ...range(VISIBLE_ACCOUNT, OLDER)];
const byId = (ids: string[]) => [...ids].toSorted((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1));

const READS: Read[] = [
  {
    name: "home",
    operation: homeTimeline,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: friendStatuses,
    minId: true,
    // FRIEND's stream, the viewer's own and FRIEND's mentions of the viewer, and FRIEND judged by each author rule.
    evaluations: 3 * STREAM * BY_STATUS + 2,
  },
  {
    name: "list",
    operation: listTimeline,
    input: (page) => ({ credential, id: LIST, page, present: PRESENT }),
    expected: friendStatuses,
    minId: true,
    // FRIEND's stream, and FRIEND judged by the author rule.
    evaluations: STREAM * BY_STATUS + 1,
  },
  {
    name: "public",
    operation: publicTimeline,
    input: (page) => ({ credential, now: NOW, page, local: false, remote: false, onlyMedia: false, present: PRESENT }),
    expected: (newer) => byId([...friendStatuses(newer), ...range(LOCAL_NEWER, newer), ...range(LOCAL_OLDER, OLDER)]),
    minId: true,
    evaluations: WINDOW * BY_STATUS,
  },
  {
    name: "hashtag",
    operation: tagTimeline,
    input: (page) => ({
      credential,
      now: NOW,
      page,
      tag: "cats",
      any: [],
      all: [],
      none: [],
      local: false,
      remote: false,
      onlyMedia: false,
      present: PRESENT,
    }),
    expected: friendStatuses,
    minId: true,
    evaluations: WINDOW * BY_STATUS,
  },
  {
    name: "account statuses",
    operation: accountStatuses,
    input: (page) => ({
      credential,
      now: NOW,
      account: FRIEND,
      page,
      onlyMedia: false,
      excludeReplies: false,
      excludeReblogs: false,
      pinned: false,
      tagged: null,
      present: PRESENT,
    }),
    expected: friendStatuses,
    minId: true,
    // And FRIEND, the account read.
    evaluations: WINDOW * BY_STATUS + 1,
  },
  {
    name: "bookmarks",
    operation: bookmarks,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: friendStatuses,
    minId: true,
    evaluations: WINDOW * BY_STATUS,
  },
  {
    name: "favourites",
    operation: favourites,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: friendStatuses,
    minId: true,
    evaluations: WINDOW * BY_STATUS,
  },
  {
    name: "notifications",
    operation: listNotifications,
    input: (page) => ({ credential, page, types: [], excludeTypes: [], accountId: null, present: PRESENT }),
    expected: friendStatuses,
    key: (item) => (item as unknown as { status: { id: string } }).status.id,
    minId: true,
    evaluations: WINDOW * BY_NOTIFICATION,
  },
  {
    name: "followers",
    operation: listFollows,
    input: (page) => ({ credential, now: NOW, account: FRIEND, direction: "followers", page, present: PRESENT }),
    // The viewer follows FRIEND first, below every other follower.
    expected: (newer) => [...visibleAccounts(newer), VIEWER],
    minId: true,
    // And FRIEND, the account read.
    evaluations: WINDOW * BY_ACCOUNT + 1,
  },
  {
    name: "follow requests",
    operation: listFollowRequests,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: visibleAccounts,
    minId: true,
    evaluations: WINDOW * BY_ACCOUNT,
  },
  {
    name: "notification requests",
    operation: listNotificationRequests,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: visibleAccounts,
    key: (item) => (item as unknown as { account: { id: string } }).account.id,
    minId: true,
    evaluations: WINDOW * BY_ACCOUNT,
  },
  {
    name: "list members",
    operation: listAccounts,
    input: (page) => ({ credential, id: MEMBERS, page, present: PRESENT }),
    expected: visibleAccounts,
    minId: true,
    evaluations: WINDOW * BY_ACCOUNT,
  },
  {
    name: "endorsements",
    operation: listEndorsements,
    input: (page) => ({ credential, page, present: PRESENT }),
    expected: visibleAccounts,
    minId: true,
    evaluations: WINDOW * BY_ACCOUNT,
  },
  {
    name: "following",
    operation: listFollows,
    input: (page) => ({ credential, now: NOW, account: FRIEND, direction: "following", page, present: PRESENT }),
    expected: visibleAccounts,
    minId: true,
    // And FRIEND, the account read.
    evaluations: WINDOW * BY_ACCOUNT + 1,
  },
  {
    name: "reblogged_by",
    operation: interactors,
    input: (page) => ({ credential, now: NOW, id: id(FRIEND_OLDER, 1), kind: "reblogged_by", page, present: PRESENT }),
    expected: visibleAccounts,
    minId: true,
    // And the status's author.
    evaluations: WINDOW * BY_ACCOUNT + BY_STATUS,
  },
  {
    name: "favourited_by",
    operation: interactors,
    input: (page) => ({ credential, now: NOW, id: id(FRIEND_OLDER, 0), kind: "favourited_by", page, present: PRESENT }),
    // The viewer favourited it first.
    expected: (newer) => [...visibleAccounts(newer), VIEWER],
    minId: true,
    // And the status's author.
    evaluations: WINDOW * BY_ACCOUNT + BY_STATUS,
  },
];

function answerOf(output: unknown): Record<string, unknown> {
  let value = output as Record<string, unknown>;
  while (value.status === "ok" && "value" in value) {
    value = value.value as Record<string, unknown>;
  }
  return value;
}

function pageOf(output: unknown): Page<{ id: string }> {
  return answerOf(output) as unknown as Page<{ id: string }>;
}

const cutEmpty = (r: Read): GrownRead => ({
  name: r.name,
  operation: r.operation,
  input: r.input(PAGE),
  shows: (output) => pageOf(output).items.length === 0 && pageOf(output).cut === true,
});

async function read(store: StoreStub, r: Read, page: PageQuery): Promise<Page<{ id: string }>> {
  return pageOf(
    await runInDurableObject(store, (_instance, state) => r.operation.run(state.storage.sql, r.input(page) as never)),
  );
}

async function walk(store: StoreStub, r: Read, direction: "older" | "newer") {
  const key = r.key ?? ((item: { id: string }) => item.id);
  const seen: string[] = [];
  const requests: number[] = [];
  let page: PageQuery = direction === "older" ? PAGE : { ...PAGE, minId: "0" };
  for (;;) {
    const answer = await read(store, r, page);
    requests.push(answer.items.length);
    const items = answer.items.map(key);
    seen.push(...(direction === "older" ? items : items.toReversed()));
    const more = answer.cut === true || answer.items.length >= PAGE.limit;
    const cursor = direction === "older" ? answer.oldest : answer.newest;
    if (!more || cursor === null) {
      return { seen, requests };
    }
    page = direction === "older" ? { ...PAGE, maxId: cursor } : { ...PAGE, minId: cursor };
    expect(requests.length, `${r.name} ${direction}: too many requests`).toBeLessThan(200);
  }
}

describe("filtered reads read a candidate window, however long the hidden range in front (RES-7)", () => {
  // A hidden row's cost depends on its kind, so reads compare windows of hidden rows only (100 or 20,000).
  it("reads the same rows with 100 or 20,000 hidden rows of each kind before the visible ones", async () => {
    const short = await world(20);
    for (const r of READS) {
      const shortPage = await read(short, r, PAGE);
      expect([r.name, shortPage.items.length > 0 || r.name === "public"]).toEqual([r.name, true]);
    }
    const grown = await grownReads(await world(100), await world(20_000), READS.map(cutEmpty), {
      allowance: ALLOWANCE,
    });
    expect(grown).toEqual([]);
  }, 300_000);

  // Measured at 1.0 to 2.5 times the deletions' rows per read; the budget is DOMAIN_BUDGET times.
  it("reads the same rows when an instance domain block hides them, within a budget of the deletions", async () => {
    const many = await world(20_000, 0, 0, "domain");
    const deleting = await world(20_000);
    const grown = await grownReads(await world(100, 0, 0, "domain"), many, READS.map(cutEmpty), {
      allowance: ALLOWANCE,
    });
    const over: string[] = [];
    for (const r of READS) {
      const manyRows = await rowsRead({ store: many }, r.operation, r.input(PAGE) as never);
      const deletingRows = await rowsRead({ store: deleting }, r.operation, r.input(PAGE) as never);
      if (manyRows > DOMAIN_BUDGET * deletingRows) {
        over.push(`${r.name}: ${manyRows} > ${DOMAIN_BUDGET} × ${deletingRows}`);
      }
    }
    expect(grown).toEqual([]);
    expect(over).toEqual([]);
  }, 300_000);

  // The walk reads a key from its last MAX_BLOCK_LABELS labels (audience.ts ruledSql), so longer keys add bounded rows.
  it("reads the same rows when the hidden accounts' keys have MAX_BLOCK_LABELS labels or 40", async () => {
    const deleting = await world(20_000);
    const eight = await world(20_000, 0, 0, "domain", MAX_BLOCK_LABELS);
    const forty = await world(20_000, 0, 0, "domain", 40);
    const [SEEKS, KEYS] = [3, 2];
    const differ: string[] = [];
    for (const r of READS) {
      const input = r.input(PAGE) as never;
      const [deletingRows, eightRows, fortyRows] = [
        await rowsRead({ store: deleting }, r.operation, input),
        await rowsRead({ store: eight }, r.operation, input),
        await rowsRead({ store: forty }, r.operation, input),
      ];
      const evaluations = r.evaluations;
      const bound =
        deletingRows + evaluations * (SEEKS + KEYS * (1 + (MAX_BLOCK_LABELS - 1))) + evaluations * KEYS + ALLOWANCE;
      const [eightPage, fortyPage] = [await read(eight, r, PAGE), await read(forty, r, PAGE)];
      expect([r.name, eightPage.items.length, eightPage.cut]).toEqual([r.name, 0, true]);
      if (
        eightRows !== fortyRows ||
        JSON.stringify(eightPage) !== JSON.stringify(fortyPage) ||
        Math.max(eightRows, fortyRows) > bound
      ) {
        differ.push(`${r.name}: ${eightRows} against ${fortyRows}, within ${bound}`);
      }
    }
    expect(differ).toEqual([]);
  }, 300_000);

  // The grouped list's walk reads at most GROUP_WALK notifications, shown or hidden: it is compared beyond that.
  it("reads the same rows on the outbox, the notification policy, and the grouped notifications past their walk", async () => {
    const reads: [Omit<GrownRead, "shows">, number, (answer: Record<string, unknown>) => boolean][] = [
      [
        { name: "outbox", operation: getOutbox, input: { username: "local", before: "999999999999999999" } },
        100,
        (answer) => (answer.items as unknown[]).length === 0 && answer.next !== null,
      ],
      [
        { name: "outbox collection", operation: getOutbox, input: { username: "local", before: null } },
        100,
        (answer) => typeof answer.total === "number" && answer.next === null,
      ],
      // Its summary counts the newest 100 requests, then applies availability: GONE_i's are the newest.
      [
        { name: "notification policy", operation: getNotificationPolicy, input: { credential } },
        100,
        (answer) =>
          typeof answer.policy === "object" &&
          (answer.summary as { pending_requests_count: number }).pending_requests_count === 0,
      ],
      [
        {
          name: "grouped notifications",
          operation: listGroupedNotifications,
          input: {
            credential,
            page: PAGE,
            types: [],
            excludeTypes: [],
            groupedTypes: null,
            includeFiltered: false,
            expandAccounts: "full",
            present: PRESENT,
          },
        },
        2_500,
        (answer) => (answer.notification_groups as unknown[]).length === 0 && answer.next !== null,
      ],
    ];
    const grown: string[] = [];
    for (const by of ["deleting", "domain"] as const) {
      const many = await world(20_000, 0, 0, by);
      for (const [read, hidden, shows] of reads) {
        const named = { ...read, name: `${read.name} (${by})`, shows: (output: unknown) => shows(answerOf(output)) };
        grown.push(...(await grownReads(await world(hidden, 0, 0, by), many, [named], { allowance: ALLOWANCE })));
      }
    }
    expect(grown).toEqual([]);
  }, 300_000);
});

describe("the profile web page reads from its cursor, however many newer posts", () => {
  it("reads the same rows below a cursor with 100 or 20,000 newer posts", async () => {
    const below = JSON.stringify(range(LOCAL_OLDER, 20));
    const read: GrownRead = {
      name: "profile page",
      operation: webProfilePage,
      input: postsTab("local", id(LOCAL_OLDER, 20), NOW),
      shows: (output) =>
        JSON.stringify((answerOf(output) as { statuses: { id: string }[] }).statuses.map((s) => s.id)) === below,
    };
    expect(await grownReads(await world(0, 100), await world(0, 20_000), [read], { allowance: ALLOWANCE })).toEqual([]);
  }, 120_000);
});

describe("paging moves through empty windows (RES-7)", () => {
  it.each(["deleting", "domain"] as const)(
    "reaches every visible row on both sides of 1,000 hidden ones (%s), once and in order, by max_id and by min_id",
    async (by) => {
      const NEWER = 5;
      const store = await world(1_000, NEWER, 0, by);
      for (const r of READS) {
        const expected = r.expected(NEWER);
        const older = await walk(store, r, "older");
        expect([r.name, older.seen]).toEqual([r.name, expected]);
        expect([r.name, older.requests.includes(0)]).toEqual([r.name, true]);
        if (r.minId === true) {
          const newer = await walk(store, r, "newer");
          expect([r.name, newer.seen]).toEqual([r.name, expected.toReversed()]);
        }
      }
    },
    300_000,
  );

  it("pages the profile web page through hidden private posts to the public ones below", async () => {
    const store = await world(0, 5, 1_000);
    const seen: string[] = [];
    let maxId: string | null = null;
    for (let requests = 0; ; requests++) {
      expect(requests).toBeLessThan(100);
      const output = answerOf(
        await runInDurableObject(store, (_instance, state) =>
          webProfilePage.run(state.storage.sql, postsTab("local", maxId, NOW)),
        ),
      ) as { statuses: { id: string }[]; paging: Paging };
      seen.push(...output.statuses.map((status) => status.id));
      if (olderOf(output) === null) {
        break;
      }
      maxId = olderOf(output);
    }
    expect(seen).toEqual([...range(LOCAL_NEWER, 5), ...range(LOCAL_OLDER, OLDER)]);
  }, 120_000);

  it("pages the outbox through boosts of unavailable authors' statuses to the posts below", async () => {
    const store = await world(1_000, 5);
    const seen: string[] = [];
    let before = "999999999999999999";
    for (let requests = 0; ; requests++) {
      expect(requests).toBeLessThan(100);
      const output = answerOf(
        await runInDurableObject(store, (_instance, state) =>
          getOutbox.run(state.storage.sql, { username: "local", before }),
        ),
      ) as { items: string[]; next: string | null };
      seen.push(...output.items.map((item) => (JSON.parse(item) as { object: { id: string } }).object.id));
      if (output.next === null) {
        break;
      }
      before = output.next;
    }
    expect(seen.map((object) => object.slice(object.lastIndexOf("/") + 1))).toEqual([
      ...range(LOCAL_NEWER, 5),
      ...range(LOCAL_OLDER, OLDER),
    ]);
  }, 120_000);

  it("pages a notification group's accounts through hidden senders", async () => {
    const store = await world(0);
    const GROUP = "favourite-1";
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 500 - 1)
				INSERT INTO accounts (id, uri, username, domain, deleted_at)
				SELECT CAST(?1 + i AS TEXT), 'https://gone.example/users/g' || i, 'g' || i, 'gone.example', ?2 FROM n`,
        String(GONE_ACCOUNT),
        new Date(NOW).toISOString(),
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 5 - 1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT CAST(?1 + i AS TEXT), 'https://visible.example/users/n' || i, 'n' || i, 'visible.example' FROM n`,
        String(NEWER_ACCOUNT),
      );
      sql.exec(
        "INSERT INTO statuses (id, uri, account_id, visibility, content, published_at) VALUES (?, 'https://kopje.test/s', ?, 'public', '', ?)",
        id(LOCAL_NEWER, 0),
        VIEWER,
        new Date(NOW).toISOString(),
      );
      for (const base of [VISIBLE_ACCOUNT, GONE_ACCOUNT, NEWER_ACCOUNT]) {
        sql.exec(
          `INSERT INTO notifications (account_id, type, from_account_id, status_id, group_key)
					SELECT ?1, 'favourite', id, ?2, ?3 FROM accounts WHERE id >= ?4 AND id < ?5 ORDER BY id`,
          VIEWER,
          id(LOCAL_NEWER, 0),
          GROUP,
          String(base),
          String(base + 1000000n),
        );
      }
    });
    const r: Read = {
      name: "notification group accounts",
      operation: notificationGroupAccounts,
      input: (page) => ({ credential, groupKey: GROUP, page, present: PRESENT }),
      expected: visibleAccounts,
      evaluations: WINDOW * BY_ACCOUNT,
    };
    const older = await walk(store, r, "older");
    expect(older.seen).toEqual(visibleAccounts(5));
    expect(older.requests.includes(0)).toBe(true);
  }, 120_000);
});

// A viewer who may not see a status by its visibility never learns its id from a windowed read.
describe('windows never take a row hidden by its visibility as a candidate (docs/visibility.md "Read bounds")', () => {
  it("answers no id of a private or direct status in any field, to the viewer or anonymously", async () => {
    const HIDDEN = 1_000;
    const DIRECT = 870000000000000000n;
    const store = await world(0);
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const at = new Date(NOW).toISOString();
      for (const [base, visibility] of [
        [LOCAL_PRIVATE, "private"],
        [DIRECT, "direct"],
      ] as const) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
					SELECT CAST(?2 + i AS TEXT), 'https://kopje.test/objects/' || (?2 + i), ?3, ?4, '<p>#cats</p>', ?5 FROM n`,
          HIDDEN,
          String(base),
          LOCAL,
          visibility,
          at,
        );
        sql.exec(
          `INSERT INTO status_tags (status_id, name, public) SELECT id, 'cats', 0 FROM statuses WHERE account_id = ? AND visibility = ?`,
          LOCAL,
          visibility,
        );
      }
      sql.exec(
        "INSERT INTO status_mentions (status_id, account_id) SELECT id, ? FROM statuses WHERE visibility = 'direct'",
        FRIEND,
      );
      for (const table of ["bookmarks", "favourites"]) {
        sql.exec(
          `INSERT INTO ${table} (account_id, status_id) SELECT ?, id FROM statuses WHERE account_id = ? AND visibility = 'private'`,
          VIEWER,
          LOCAL,
        );
      }
      sql.exec(
        `INSERT INTO notifications (account_id, type, from_account_id, status_id)
				SELECT ?, 'mention', ?, id FROM statuses WHERE account_id = ? AND visibility = 'private'`,
        VIEWER,
        LOCAL,
        LOCAL,
      );
      sql.exec("INSERT INTO list_accounts (list_id, account_id) VALUES (?, ?)", LIST, LOCAL);
      const ORIGINAL = 880000000000000000n;
      const WRAPPER = 885000000000000000n;
      for (const [base, reblogOf] of [
        [ORIGINAL, null],
        [WRAPPER, ORIGINAL],
      ] as const) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, reblog_of_id)
					SELECT CAST(?2 + i AS TEXT), 'https://friend.example/objects/' || (?2 + i), ?3, 'direct',
						CASE WHEN ?5 IS NULL THEN '<p>psst</p>' ELSE '' END, ?4,
						CASE WHEN ?5 IS NULL THEN NULL ELSE CAST(?5 + i AS TEXT) END
					FROM n`,
          HIDDEN,
          String(base),
          FRIEND,
          at,
          reblogOf === null ? null : String(reblogOf),
        );
      }
      sql.exec(
        `INSERT INTO status_mentions (status_id, account_id, requires_mention, author_id)
				SELECT id, CASE WHEN reblog_of_id IS NULL THEN ?2 ELSE ?3 END, 1, ?1 FROM statuses
				WHERE account_id = ?1 AND visibility = 'direct'`,
        FRIEND,
        LOCAL,
        VIEWER,
      );
    });
    const hidden = new Set<string>();
    await runInDurableObject(store, (_instance, state) => {
      for (const row of state.storage.sql
        .exec<{ id: string }>("SELECT id FROM statuses WHERE visibility IN ('private', 'direct')")
        .toArray()) {
        hidden.add(row.id);
      }
    });
    const statusesOf = (viewer: typeof credential | null) => ({
      credential: viewer,
      now: NOW,
      account: LOCAL,
      onlyMedia: false,
      excludeReplies: false,
      excludeReblogs: false,
      pinned: false,
      tagged: null,
      present: PRESENT,
    });
    const reads: [string, StoreOperation<never, unknown>, (page: PageQuery) => unknown][] = [
      ["account statuses", accountStatuses, (page) => ({ ...statusesOf(credential), page })],
      ["account statuses (anonymous)", accountStatuses, (page) => ({ ...statusesOf(null), page })],
      ...[credential, null].flatMap(
        (viewer): [string, StoreOperation<never, unknown>, (page: PageQuery) => unknown][] =>
          ([{ onlyMedia: true }, { excludeReplies: true, excludeReblogs: true }, { tagged: "dogs" }] as const).map(
            (conditions) => [
              `account statuses ${JSON.stringify(conditions)}${viewer === null ? " (anonymous)" : ""}`,
              accountStatuses,
              (page) => ({ ...statusesOf(viewer), ...conditions, page }),
            ],
          ),
      ),
      ...[{ local: true }, { onlyMedia: true }, { none: ["cats"] }].map(
        (conditions): [string, StoreOperation<never, unknown>, (page: PageQuery) => unknown] => [
          `hashtag ${JSON.stringify(conditions)}`,
          tagTimeline,
          (page) => ({
            credential,
            now: NOW,
            page,
            tag: "cats",
            any: [],
            all: [],
            none: [],
            local: false,
            remote: false,
            onlyMedia: false,
            present: PRESENT,
            ...conditions,
          }),
        ],
      ),
      [
        "public",
        publicTimeline,
        (page) => ({ credential, now: NOW, page, local: false, remote: false, onlyMedia: false, present: PRESENT }),
      ],
      ["home", homeTimeline, (page) => ({ credential, page, present: PRESENT })],
      ["list", listTimeline, (page) => ({ credential, id: LIST, page, present: PRESENT })],
      [
        "hashtag",
        tagTimeline,
        (page) => ({
          credential,
          now: NOW,
          page,
          tag: "cats",
          any: [],
          all: [],
          none: [],
          local: false,
          remote: false,
          onlyMedia: false,
          present: PRESENT,
        }),
      ],
      [
        "notifications",
        listNotifications,
        (page) => ({ credential, page, types: [], excludeTypes: [], accountId: null, present: PRESENT }),
      ],
      ["bookmarks", bookmarks, (page) => ({ credential, page, present: PRESENT })],
      ["favourites", favourites, (page) => ({ credential, page, present: PRESENT })],
    ];
    const leaked: string[] = [];
    const check = (name: string, output: unknown) => {
      const text = JSON.stringify(answerOf(output));
      for (const statusId of text.match(/\d{18}/g) ?? []) {
        if (hidden.has(statusId)) {
          leaked.push(`${name}: ${statusId}`);
        }
      }
    };
    for (const [name, operation, input] of reads) {
      for (const page of [PAGE, { ...PAGE, minId: "1" }, { ...PAGE, maxId: "999999999999999999" }]) {
        check(
          name,
          await runInDurableObject(store, (_instance, state) => operation.run(state.storage.sql, input(page) as never)),
        );
      }
    }
    check(
      "profile page",
      await runInDurableObject(store, (_instance, state) =>
        webProfilePage.run(state.storage.sql, postsTab("local", null, NOW)),
      ),
    );
    check(
      "outbox",
      await runInDurableObject(store, (_instance, state) =>
        getOutbox.run(state.storage.sql, { username: "local", before: "999999999999999999" }),
      ),
    );
    expect(leaked).toEqual([]);
    const profile = answerOf(
      await runInDurableObject(store, (_instance, state) =>
        webProfilePage.run(state.storage.sql, postsTab("local", null, NOW)),
      ),
    ) as { statuses: { id: string }[]; paging: Paging };
    expect(profile.statuses.map((status) => status.id)).toEqual(range(LOCAL_OLDER, OLDER).slice(0, 20));
    expect(olderOf(profile)).toBe(id(LOCAL_OLDER, OLDER - 20));
  }, 120_000);

  it("answers no cursor of a follow or favourite by an account that blocks the viewer", async () => {
    const store = await world(0);
    const BLOCKERS = 200;
    const blockerIds = new Set<string>();
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT CAST(?2 + i AS TEXT), 'https://blockers.example/users/b' || i, 'b' || i, 'blockers.example' FROM n`,
        BLOCKERS,
        String(MUTED_ACCOUNT),
      );
      sql.exec(
        "INSERT INTO blocks (account_id, target_account_id) SELECT id, ? FROM accounts WHERE domain = ?",
        VIEWER,
        "blockers.example",
      );
      sql.exec(
        "INSERT INTO follows (account_id, target_account_id, state) SELECT id, ?, 'accepted' FROM accounts WHERE domain = ?",
        FRIEND,
        "blockers.example",
      );
      sql.exec(
        "INSERT INTO favourites (account_id, status_id) SELECT id, ? FROM accounts WHERE domain = ?",
        id(FRIEND_OLDER, 0),
        "blockers.example",
      );
      for (const table of ["follows", "favourites"]) {
        for (const row of sql
          .exec<{ id: string }>(
            `SELECT CAST(e.id AS TEXT) AS id FROM ${table} e JOIN accounts a ON a.id = e.account_id WHERE a.domain = ?`,
            "blockers.example",
          )
          .toArray()) {
          blockerIds.add(`${table}:${row.id}`);
        }
      }
    });
    for (const [table, r] of [
      ["follows", READS.find((x) => x.name === "followers")],
      ["favourites", READS.find((x) => x.name === "favourited_by")],
    ] as const) {
      if (r === undefined) {
        throw new Error("no such read");
      }
      const answer = await read(store, r, PAGE);
      for (const cursor of [answer.newest, answer.oldest]) {
        expect([r.name, blockerIds.has(`${table}:${cursor ?? ""}`)]).toEqual([r.name, false]);
      }
      expect(answer.items.map((item) => item.id).filter((x) => BigInt(x) >= MUTED_ACCOUNT)).toEqual([]);
    }
  }, 120_000);
});

describe("limit=0 builds the profiles of its answer only", () => {
  it("reads at most 1,000 account rows across windows of available and unavailable members", async () => {
    const store = await world(0);
    await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const bio = `<p>${"x".repeat(4 * 1024)}</p>`;
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 6000 - 1)
				INSERT INTO accounts (id, uri, username, domain, note, deleted_at)
				SELECT CAST(980000000000000000 + i AS TEXT), 'https://big.example/users/b' || i, 'b' || i, 'big.example', ?1,
					CASE WHEN i >= 3000 AND ((i - 3000) % 3 <> 0 OR i >= 5997) THEN ?2 END
				FROM n`,
        bio,
        new Date(NOW).toISOString(),
      );
      sql.exec(
        "INSERT INTO list_accounts (list_id, account_id) SELECT ?, id FROM accounts WHERE domain = 'big.example'",
        MEMBERS,
      );
    });
    const input = { credential, id: MEMBERS, page: null, present: PRESENT };
    const counted = await runInDurableObject(store, (_instance, state) => {
      let profiles = 0;
      const real = state.storage.sql;
      const counting = {
        exec: (query: string, ...params: SqlStorageValue[]) => {
          const cursor = real.exec(query, ...params);
          return {
            toArray: () => {
              const rows = cursor.toArray();
              profiles += rows.filter((row) => "note" in row && "display_name" in row).length;
              return rows;
            },
            one: () => cursor.one(),
          };
        },
      } as unknown as SqlStorage;
      const output = answerOf(listAccounts.run(counting, input)) as { items: { id: string }[] };
      return { profiles, answered: output.items.length };
    });
    expect(counted).toEqual({ answered: 1_000, profiles: 1_000 });
  }, 120_000);
});

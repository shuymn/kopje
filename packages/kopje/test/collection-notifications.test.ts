import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { jsonBytes } from "../src/domain/answer-budget";
import { domainReader, notifiedCollection } from "../src/domain/collection-presenter";
import {
  addCollectionItem,
  COLLECTION_JSON_MAX,
  deleteCollection,
  pruneCollectionItems,
  RETIRED_ROWS_PER_ROUND,
  removeCollectionItem,
  severCollections,
} from "../src/domain/collections";
import { PURGE_BATCH, purgeBatch } from "../src/domain/inbox";
import { INSTANCE_DOMAIN_SQL } from "../src/domain/instance-domain";
import { FALLBACK_JSON_MAX } from "../src/domain/notification-fallback";
import { listGroupedNotifications } from "../src/domain/notification-groups";
import { listNotifications, MAX_PUSH_BACKLOG } from "../src/domain/notifications";
import { completePush, confirmPush } from "../src/domain/push";
import { streamUnit } from "../src/domain/streaming";
import { MAX_STORED_COLLECTIONS, MAX_STORED_ITEMS } from "../src/platform/stored-bounds";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, bearer, seedAccount, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";
import { accessAdminStore, copyConfig, dumpViaRpc, importViaRpc } from "./ops-helpers";
import { CONSERVATIVE_JSON } from "./presented-maxima";
import { measuredStatements } from "./read-helpers";
import { community, remoteAccount, type User } from "./status-helpers";

const T = "2026-10-11T00:00:00.000Z";

type Answer = { status: number; body: Record<string, unknown> & { id?: string }; text: string };

async function call(h: ApiHarness, method: string, path: string, user: User, body?: unknown): Promise<Answer> {
  const response = await h.request(
    path,
    bearer(user.token, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
  const text = await response.text();
  return { status: response.status, body: (text === "" ? {} : JSON.parse(text)) as Answer["body"], text };
}

async function world() {
  const h = await community(["alice", "bob", "carol", "dave"]);
  await sql(h.store, "UPDATE accounts SET discoverable = 1");
  return { h, ...h.users };
}

async function created(h: ApiHarness, owner: User, members: User[], fields: Record<string, unknown> = {}) {
  const answer = await call(h, "POST", "/api/v1/collections", owner, {
    name: "c",
    sensitive: false,
    discoverable: true,
    account_ids: members.map((member) => member.id),
    ...fields,
  });
  expect(answer.status, answer.text).toBe(200);
  return (answer.body.collection as { id: string }).id;
}

type Row = {
  id: number;
  account_id: string;
  type: string;
  from_account_id: string;
  collection_item_id: string | null;
  collection_id: string | null;
  filtered: number;
};

const rows = (h: ApiHarness, type: string) =>
  sql<Row>(
    h.store,
    `SELECT id, account_id, type, from_account_id, collection_item_id, collection_id, filtered FROM notifications
		WHERE type = ? ORDER BY account_id, id`,
    type,
  );

const itemOf = async (h: ApiHarness, collection: string, member: string) =>
  (
    await sql<{ id: string }>(
      h.store,
      "SELECT id FROM collection_items WHERE collection_id = ? AND account_id = ?",
      collection,
      member,
    )
  )[0]?.id;

describe("added_to_collection (2-T4)", () => {
  // Fails if R15's own-sender arm admits the type (shownSql's first term: `... IN ('poll', 'moderation_warning',
  // 'added_to_collection')`): alice is notified of her own item.
  it("notifies each local member added, on create and on add, never the owner featuring itself", async () => {
    const { h, alice, bob, carol } = await world();
    const collection = await created(h, alice, [alice, bob]);
    expect(await sql(h.store, "SELECT count(*) AS n FROM collection_items")).toEqual([{ n: 2 }]);
    const added = await call(h, "POST", `/api/v1/collections/${collection}/items`, alice, { account_id: carol.id });
    expect(added.status, added.text).toBe(200);
    expect(await rows(h, "added_to_collection")).toEqual(
      [
        { member: bob, item: await itemOf(h, collection, bob.id) },
        { member: carol, item: await itemOf(h, collection, carol.id) },
      ]
        .map(({ member, item }) => ({
          id: expect.any(Number),
          account_id: member.id,
          type: "added_to_collection",
          from_account_id: alice.id,
          collection_item_id: item,
          collection_id: null,
          filtered: 0,
        }))
        .toSorted((a, b) => a.account_id.localeCompare(b.account_id)),
    );
  });

  it("is filtered by the recipient's policy, as the other filterable types", async () => {
    const { h, alice, bob, carol } = await world();
    await sql(
      h.store,
      "INSERT INTO notification_policies (account_id, for_not_following) VALUES (?, 'filter')",
      bob.id,
    );
    await created(h, alice, [bob, carol]);
    expect(
      (await rows(h, "added_to_collection")).map((row) => [row.account_id === bob.id ? "bob" : "carol", row.filtered]),
    ).toEqual(
      expect.arrayContaining([
        ["bob", 1],
        ["carol", 0],
      ]),
    );
  });

  it("goes with its item", async () => {
    const { h, alice, bob, carol } = await world();
    const collection = await created(h, alice, [bob, carol]);
    const item = await itemOf(h, collection, bob.id);
    const removed = await call(h, "DELETE", `/api/v1/collections/${collection}/items/${item}`, alice);
    expect(removed.status, removed.text).toBe(200);
    expect((await rows(h, "added_to_collection")).map((row) => row.account_id)).toEqual([carol.id]);
  });
});

describe("collection_update (2-T5)", () => {
  it("notifies each accepted local member once per change of a listed field, replacing the earlier", async () => {
    const { h, alice, bob, carol, dave } = await world();
    const collection = await created(h, alice, [alice, bob, carol]);
    // dave's item waits (an imported pending row of a local account): Mastodon notifies accepted members only.
    await sql(
      h.store,
      `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
			VALUES ('600000000000000001', ?, ?, 0, 2, ?, ?)`,
      collection,
      dave.id,
      T,
      T,
    );
    const patch = async (body: Record<string, unknown>) => {
      const answer = await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, body);
      expect(answer.status, answer.text).toBe(200);
      return answer.body.collection as Record<string, unknown>;
    };
    const updates = async () =>
      (await rows(h, "collection_update")).map((row) => ({
        account: row.account_id,
        id: row.id,
        collection: row.collection_id,
      }));
    await patch({ name: "renamed" });
    const first = await updates();
    expect(first.map((row) => [row.account, row.collection])).toEqual(
      [bob.id, carol.id].toSorted().map((account) => [account, collection]),
    );
    for (const change of [{ name: "again" }, { description: "d" }, { sensitive: true }, { tag_name: "cats" }]) {
      const before = await updates();
      await patch(change);
      const after = await updates();
      expect(after.map((row) => row.account)).toEqual(before.map((row) => row.account));
      after.forEach((row, n) => expect(row.id, JSON.stringify(change)).toBeGreaterThan(before[n]!.id));
    }
    const settled = await updates();
    expect(await patch({ discoverable: false })).toMatchObject({ discoverable: false });
    expect(await patch({ language: "fr" })).toMatchObject({ language: "fr" });
    expect(await updates()).toEqual(settled);
  });

  // Mastodon deletes the earlier collection_update first; Kopje leaves it (docs/mastodon-deviations.md, "Collections").
  it("keeps the collection_update written before the mute when a later update is not notified", async () => {
    const { h, alice, bob } = await world();
    const collection = await created(h, alice, [bob]);
    const patch = async (name: string) =>
      expect((await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name })).status).toBe(200);
    const ids = async () => (await rows(h, "collection_update")).map((row) => row.id);
    await patch("first");
    const before = await ids();
    expect(before).toHaveLength(1);
    expect((await call(h, "POST", `/api/v1/accounts/${alice.id}/mute`, bob, { notifications: true })).status).toBe(200);
    await patch("muted");
    expect(await ids()).toEqual(before);
    expect((await call(h, "POST", `/api/v1/accounts/${alice.id}/unmute`, bob)).status).toBe(200);
    await patch("again");
    const after = await ids();
    expect(after).toHaveLength(1);
    expect(after[0]).toBeGreaterThan(before[0]!);
  });

  it("goes with its collection", async () => {
    const { h, alice, bob } = await world();
    const collection = await created(h, alice, [bob]);
    await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name: "renamed" });
    expect((await rows(h, "collection_update")).length).toBe(1);
    expect((await call(h, "DELETE", `/api/v1/collections/${collection}`, alice)).status).toBe(200);
    expect(await sql(h.store, "SELECT type, count(*) AS n FROM notifications GROUP BY type")).toEqual([]);
  });
});

type Presented = { type: string; account: { id: string }; collection?: { id: string; items: { id: string }[] } };
type Fallback = { title: string; summary: string; description: null };

async function presented(h: ApiHarness, carol: User, query = "") {
  const v1 = await call(h, "GET", `/api/v1/notifications${query}`, carol);
  const v2 = await call(h, "GET", `/api/v2/notifications${query}`, carol);
  expect(v1.status, v1.text).toBe(200);
  expect(v2.status, v2.text).toBe(200);
  const groups = (v2.body as unknown as { notification_groups: (Presented & { fallback?: Fallback })[] })
    .notification_groups;
  return { v1: v1.body as unknown as (Presented & { fallback?: Fallback })[], v2: groups };
}

describe("presentation, fallback and push titles (2-T7)", () => {
  it("presents the collection to its recipient, with the items R45 shows the recipient, on v1 and v2", async () => {
    const { h, alice, bob, carol, dave } = await world();
    expect((await call(h, "POST", `/api/v1/accounts/${dave.id}/block`, carol)).status).toBe(200);
    const collection = await created(h, alice, [bob, carol, dave]);
    expect((await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name: "renamed" })).status).toBe(200);
    const shown = [await itemOf(h, collection, bob.id), await itemOf(h, collection, carol.id)];
    const { v1, v2 } = await presented(h, carol);
    const entry = (type: string) => ({
      type,
      account: expect.objectContaining({ id: alice.id }),
      collection: expect.objectContaining({
        id: collection,
        items: shown.map((id): unknown => expect.objectContaining({ id })),
      }),
    });
    expect(v1).toEqual([
      expect.objectContaining(entry("collection_update")),
      expect.objectContaining(entry("added_to_collection")),
    ]);
    expect(v2.map(({ type, collection: c }) => ({ type, collection: c }))).toEqual(
      ["collection_update", "added_to_collection"].map((type) => {
        const { account: _, ...rest } = entry(type);
        return rest;
      }),
    );
  });

  // Fails if notifiedCollection leaves R45 to its callers' R15: handed a notification whose collection R45 hides from
  // its recipient (the owner blocks it, which leaves the collection_update stored), it presents the collection.
  it("presents no collection R45 hides from the recipient, whatever its caller read", async () => {
    const { h, alice, bob } = await world();
    const collection = await created(h, alice, [bob]);
    expect((await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name: "renamed" })).status).toBe(200);
    const [row] = await rows(h, "collection_update");
    const presented = () =>
      runInDurableObject(h.store, (_instance, state) => {
        const db = new Db(state.storage.sql);
        return notifiedCollection(db, String(row!.id), bob.id, "https://kopje.test", domainReader(db))?.id ?? null;
      });
    expect(await presented()).toBe(collection);
    expect((await call(h, "POST", `/api/v1/accounts/${bob.id}/block`, alice)).status).toBe(200);
    expect((await rows(h, "collection_update")).map((r) => r.id)).toEqual([row!.id]);
    expect(await presented()).toBeNull();
  });

  it("reads the instance's domain once for a page's remote collections, on v1 and v2", async () => {
    const { h, carol } = await world();
    const owner = await remoteAccount(h.store, "owner");
    for (let n = 1; n <= 3; n++) {
      const id = String(500000000000000000n + BigInt(n));
      await sql(
        h.store,
        `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
				VALUES (?1, ?2, 0, 'c', 0, 1, ?3, ?4, ?4)`,
        id,
        owner,
        `https://remote.example/c/${n}`,
        T,
      );
      await sql(
        h.store,
        `INSERT INTO notifications (account_id, type, from_account_id, collection_id, created_at)
				VALUES (?, 'collection_update', ?, ?, ?)`,
        carol.id,
        owner,
        id,
        T,
      );
    }
    const credential = { tokenHash: await sha256Hex(carol.token), scope: "read" as const, now: NOW };
    const page = {
      credential,
      page: { limit: 40 },
      types: [],
      excludeTypes: [],
      includeFiltered: false,
      present: { origin: "https://kopje.test" },
    };
    const domainReads = (statements: { query: string }[]) =>
      statements.filter(({ query }) => query.replace(/\s+/g, " ").trim() === INSTANCE_DOMAIN_SQL).length;
    const v1 = await measuredStatements(h, listNotifications, { ...page, accountId: null });
    const v2 = await measuredStatements(h, listGroupedNotifications, {
      ...page,
      groupedTypes: null,
      expandAccounts: "full",
    });
    const shown = (output: unknown) =>
      JSON.stringify(output).match(/"uri":"https:\/\/remote\.example\/c\/\d"/g)?.length;
    expect({
      v1: [shown(v1.output), domainReads(v1.statements)],
      v2: [shown(v2.output), domainReads(v2.statements)],
    }).toEqual({ v1: [3, 1], v2: [3, 1] });
  });

  it("reads the instance's domain once for a streamed collection notification", async () => {
    const h = await community(["bob"]);
    const bob = h.users.bob;
    const owner = await remoteAccount(h.store, "owner");
    const id = "500000000000000001";
    const uri = "https://remote.example/c/1";
    await sql(
      h.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
			VALUES (?, ?, 0, 'c', 0, 1, ?, ?, ?)`,
      id,
      owner,
      uri,
      T,
      T,
    );
    const [n] = await sql<{ id: string }>(
      h.store,
      `INSERT INTO notifications (account_id, type, from_account_id, collection_id, created_at)
			VALUES (?, 'collection_update', ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
      bob.id,
      owner,
      id,
      T,
    );
    const { output, statements } = await measuredStatements(h, streamUnit, {
      kind: "notification",
      subject: n!.id,
      accountId: bob.id,
      tokenHashes: [await sha256Hex(bob.token)],
      now: NOW,
    });
    expect(output.payload).toMatchObject({ collection: { uri } });
    expect(statements.filter(({ query }) => query === INSTANCE_DOMAIN_SQL)).toHaveLength(1);
  });

  // RES-3: a collection notification adds no shape to "Maxima of presented units" (docs/threat-model.md).
  it("presents within a warning notification's maximum, so it adds no shape", () => {
    const id = "9".repeat(20);
    const parts = CONSERVATIVE_JSON.account + COLLECTION_JSON_MAX + FALLBACK_JSON_MAX;
    const keys = { type: "collection_update", fallback: 0, collection: 0 };
    const notification =
      jsonBytes({ id, ...keys, created_at: T, group_key: `ungrouped-${id}`, filtered: true, account: 0 }) + parts;
    const group =
      jsonBytes({
        group_key: `ungrouped-${id}`,
        notifications_count: 1,
        most_recent_notification_id: Number.MAX_SAFE_INTEGER,
        page_min_id: id,
        page_max_id: id,
        latest_page_notification_at: T,
        sample_account_ids: [id],
        ...keys,
      }) + parts;
    expect({ notification, group }).toEqual({ notification: 208_847, group: 208_999 });
    expect(notification).toBeLessThan(CONSERVATIVE_JSON.warningNotification);
    expect(group).toBeLessThan(CONSERVATIVE_JSON.warningGroup);
  });

  it("gives each type its fallback, the owner by its mention link, to a client that does not support it", async () => {
    const { h, alice, bob } = await world();
    const collection = await created(h, alice, [bob]);
    expect((await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name: "renamed" })).status).toBe(200);
    const name =
      '<span class="h-card" translate="no"><a href="https://kopje.test/@alice" class="u-url mention">@<span>alice</span></a></span>';
    const summary =
      "You're on an app that does not support the most recent version of Mastodon. " +
      '<a href="https://kopje.test/">Visit kopje.test</a>.';
    const fallbacks = [
      { title: `${name} updated a collection you are in`, summary, description: null },
      { title: `${name} added you to a collection`, summary, description: null },
    ];
    const { v1, v2 } = await presented(h, bob, "?supported_types[]=mention");
    expect(v1.map((n) => n.fallback)).toEqual(fallbacks);
    expect(v2.map((g) => g.fallback)).toEqual(fallbacks);
    const supported = await presented(
      h,
      bob,
      "?supported_types[]=added_to_collection&supported_types[]=collection_update",
    );
    expect([...supported.v1, ...supported.v2].map((n) => n.fallback)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

it("keys a member's notifications by item and by collection (2-T6)", async () => {
  const { h, alice, bob } = await world();
  const first = await created(h, alice, [bob]);
  const second = await created(h, alice, [bob]);
  expect((await rows(h, "added_to_collection")).map((row) => row.collection_item_id)).toEqual([
    await itemOf(h, first, bob.id),
    await itemOf(h, second, bob.id),
  ]);
  for (const collection of [first, second]) {
    await call(h, "PATCH", `/api/v1/collections/${collection}`, alice, { name: "renamed" });
  }
  expect((await rows(h, "collection_update")).map((row) => row.collection_id)).toEqual([first, second]);
});

const collectionId = (n: number) => String(500000000000000000n + BigInt(n));
const itemId = (n: number) => String(600000000000000000n + BigInt(n));

async function subscriptions(h: ApiHarness, owner: string, count: number): Promise<void> {
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes)
		SELECT 'push-' || ?2 || '-' || i, 'access', (SELECT client_id FROM oauth_tokens LIMIT 1), ?2, 'push' FROM n`,
    count,
    owner,
  );
  await sql(
    h.store,
    `INSERT INTO push_subscriptions (token_hash, endpoint, key_p256dh, key_auth)
		SELECT token_hash, 'https://push.example/' || token_hash, 'k', 'a' FROM oauth_tokens WHERE token_hash GLOB 'push-*'
			AND account_id = ?`,
    owner,
  );
}

async function pushes(h: ApiHarness, notification: number, count: number): Promise<void> {
  await sql(
    h.store,
    `INSERT INTO push_deliveries (subscription_id, notification_id, state, lease_token, next_attempt_at, updated_at)
		SELECT p.id, n.id, CASE WHEN p.id % 3 = 0 THEN 'leased' ELSE 'pending' END,
			CASE WHEN p.id % 3 = 0 THEN 'lease' END, ?3, ?3
		FROM notifications n CROSS JOIN oauth_tokens t ON t.account_id = n.account_id
			CROSS JOIN push_subscriptions p ON p.token_hash = t.token_hash
		WHERE n.id = ?1 AND NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.subscription_id = p.id
			AND d.notification_id = n.id)
		ORDER BY p.id LIMIT ?2`,
    notification,
    count,
    NOW,
  );
}

async function seedCollection(h: ApiHarness, owner: string, n: number): Promise<string> {
  await sql(
    h.store,
    `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
		VALUES (?, ?, 1, 'c', 0, 1, ?, ?)`,
    collectionId(n),
    owner,
    T,
    T,
  );
  return collectionId(n);
}

async function seedItem(
  h: ApiHarness,
  collection: string,
  n: number,
  member: string | null,
  state: number,
  updatedAt = T,
): Promise<string> {
  await sql(
    h.store,
    `INSERT INTO collection_items (id, collection_id, account_id, object_uri, state, position, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    itemId(n),
    collection,
    member,
    member === null ? `https://remote.example/users/m${n}` : null,
    state,
    n + 1,
    T,
    updatedAt,
  );
  return itemId(n);
}

async function seedNotification(
  h: ApiHarness,
  recipient: string,
  from: string,
  key: { item: string } | { collection: string },
): Promise<number> {
  const [row] = await sql<{ id: number }>(
    h.store,
    `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, collection_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    recipient,
    "item" in key ? "added_to_collection" : "collection_update",
    from,
    "item" in key ? key.item : null,
    "collection" in key ? key.collection : null,
    T,
  );
  return row!.id;
}

function measured<T>(h: ApiHarness, op: (sql: SqlStorage) => T): Promise<{ answer: T; wrote: number }> {
  return runInDurableObject(h.store, (_instance, state) => {
    const db = new Db(state.storage.sql);
    const changes = () => db.first<{ n: number }>("SELECT total_changes() AS n")!.n;
    const before = changes();
    const answer = state.storage.transactionSync(() => op(state.storage.sql));
    return { answer, wrote: changes() - before };
  });
}

async function credential(user: User) {
  return { tokenHash: await sha256Hex(user.token), scope: "write:collections" as const, now: NOW };
}

const backlog = async (h: ApiHarness) =>
  (await sql<{ n: number }>(h.store, "SELECT count(*) AS n FROM push_deliveries"))[0]!.n;

describe("deletions with pushes waiting (2-T9)", () => {
  it("deletes a collection with its items, notifications and pushes in one bounded request", async () => {
    const { h, alice, bob, carol } = await world();
    await subscriptions(h, bob.id, MAX_PUSH_BACKLOG);
    const collection = await seedCollection(h, alice.id, 1);
    const items = [];
    for (let n = 0; n < MAX_STORED_ITEMS; n++) {
      items.push(await seedItem(h, collection, n, null, n < 25 ? 0 : 3));
    }
    const notifications = [];
    for (const item of items) {
      notifications.push(await seedNotification(h, bob.id, alice.id, { item }));
    }
    const updates = [
      await seedNotification(h, bob.id, alice.id, { collection }),
      await seedNotification(h, carol.id, alice.id, { collection }),
    ];
    await pushes(h, notifications[0]!, MAX_PUSH_BACKLOG / 2);
    await pushes(h, updates[0]!, MAX_PUSH_BACKLOG / 2);
    expect(await backlog(h)).toBe(MAX_PUSH_BACKLOG);
    const input = { credential: await credential(alice), id: collection, now: NOW };
    const { answer, wrote } = await measured(h, (s) => deleteCollection.run(s, input));
    expect(answer).toEqual({ status: "ok", value: "ok" });
    const locals = (await sql<{ n: number }>(h.store, "SELECT count(*) AS n FROM local_accounts"))[0]!.n;
    expect(wrote).toBeLessThanOrEqual(1 + 2 * MAX_STORED_ITEMS + locals + MAX_PUSH_BACKLOG + 1);
    expect(wrote).toBe(1 + 2 * MAX_STORED_ITEMS + updates.length + MAX_PUSH_BACKLOG + 1);
    expect(await backlog(h)).toBe(0);
    expect(await sql(h.store, "SELECT count(*) AS n FROM notifications")).toEqual([{ n: 0 }]);
  });

  it("removes an item with its notification and pushes", async () => {
    const { h, alice, bob } = await world();
    await subscriptions(h, bob.id, MAX_PUSH_BACKLOG);
    const collection = await seedCollection(h, alice.id, 1);
    const item = await seedItem(h, collection, 0, bob.id, 1);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { item }), MAX_PUSH_BACKLOG);
    const input = { credential: await credential(alice), collection, item, now: NOW };
    const { answer, wrote } = await measured(h, (s) => removeCollectionItem.run(s, input));
    expect(answer).toEqual({ status: "ok", value: "ok" });
    expect(wrote).toBe(1 + 1 + MAX_PUSH_BACKLOG + 1);
    expect(await backlog(h)).toBe(0);
  });

  it("evicts the oldest retired item with its notification and pushes", async () => {
    const { h, alice, bob, dave } = await world();
    await subscriptions(h, bob.id, MAX_PUSH_BACKLOG);
    const collection = await seedCollection(h, alice.id, 1);
    for (let n = 0; n < MAX_STORED_ITEMS; n++) {
      const retiredAt = new Date(Date.parse(T) + n).toISOString();
      await seedItem(h, collection, n, null, n < 24 ? 0 : 2, retiredAt);
    }
    const oldest = itemId(24);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { item: oldest }), MAX_PUSH_BACKLOG);
    const input = { credential: await credential(alice), collection, account: dave.id, now: NOW };
    const { answer, wrote } = await measured(h, (s) => addCollectionItem.run(s, input));
    expect(answer).toMatchObject({ status: "ok", value: { status: "ok" } });
    expect(wrote).toBe(1 + 1 + MAX_PUSH_BACKLOG + 3 + 1);
    expect(await sql(h.store, "SELECT id FROM collection_items WHERE id = ?", oldest)).toEqual([]);
    expect(await backlog(h)).toBe(0);
  });

  it("severs at most one item a collection each way, with the deleted items' notifications and pushes", async () => {
    const { h, alice, bob } = await world();
    await subscriptions(h, bob.id, MAX_PUSH_BACKLOG / MAX_STORED_COLLECTIONS);
    for (let n = 0; n < MAX_STORED_COLLECTIONS; n++) {
      const own = await seedCollection(h, alice.id, n);
      const item = await seedItem(h, own, n, bob.id, 1);
      await pushes(h, await seedNotification(h, bob.id, alice.id, { item }), MAX_PUSH_BACKLOG);
      await seedItem(h, await seedCollection(h, bob.id, 100 + n), 100 + n, alice.id, 1);
    }
    expect(await backlog(h)).toBe(MAX_PUSH_BACKLOG);
    const { wrote } = await measured(h, (s) => severCollections(new Db(s), alice.id, bob.id, NOW));
    expect(wrote).toBe(3 * MAX_STORED_COLLECTIONS + MAX_PUSH_BACKLOG + 2 * MAX_STORED_COLLECTIONS * 3 + 2);
    expect(await sql(h.store, "SELECT state, count(*) AS n FROM collection_items GROUP BY state")).toEqual([
      { state: 3, n: MAX_STORED_COLLECTIONS },
    ]);
    expect(await backlog(h)).toBe(0);
  });

  it(
    "cleans up retired items child-first, RETIRED_ROWS_PER_ROUND rows a round, continuing where it stopped",
    { timeout: 120_000 },
    async () => {
      const { h, alice, bob } = await world();
      await subscriptions(h, bob.id, 1);
      const old = new Date(NOW - 25 * 60 * 60 * 1000).toISOString();
      const ITEMS = 600;
      for (let c = 0; c < ITEMS / MAX_STORED_ITEMS; c++) {
        const collection = await seedCollection(h, alice.id, c);
        await sql(
          h.store,
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO collection_items (id, collection_id, object_uri, state, position, created_at, updated_at)
					SELECT CAST(CAST(?3 AS INTEGER) + CAST(?4 * ?2 + i AS INTEGER) AS TEXT), ?1, 'https://remote.example/m/' || i, 2, i + 1, ?5, ?5
					FROM n`,
          collection,
          MAX_STORED_ITEMS,
          "600000000000000000",
          c,
          old,
        );
      }
      await sql(
        h.store,
        `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, created_at)
				SELECT ?, 'added_to_collection', ?, id, ? FROM collection_items`,
        bob.id,
        alice.id,
        T,
      );
      await sql(
        h.store,
        `INSERT INTO push_deliveries (subscription_id, notification_id, next_attempt_at, updated_at)
				SELECT (SELECT id FROM push_subscriptions), id, ?1, ?1 FROM notifications`,
        NOW,
      );
      const counts = async (): Promise<Record<string, number>> =>
        Object.fromEntries(
          await Promise.all(
            ["push_deliveries", "notifications", "collection_items"].map(async (table): Promise<[string, number]> => [
              table,
              (await sql<{ n: number }>(h.store, `SELECT count(*) AS n FROM ${table}`))[0]!.n,
            ]),
          ),
        );
      const round = () => measured(h, (s) => pruneCollectionItems.run(s, { now: NOW }));
      const seen = [];
      for (let n = 0; n < 4; n++) {
        const { answer, wrote } = await round();
        expect(answer).toEqual({ deleted: wrote, syncDue: false });
        expect(wrote).toBeLessThanOrEqual(RETIRED_ROWS_PER_ROUND);
        seen.push(await counts());
      }
      expect(seen).toEqual([
        { push_deliveries: 100, notifications: 600, collection_items: 600 },
        { push_deliveries: 100, notifications: 100, collection_items: 600 },
        { push_deliveries: 100, notifications: 100, collection_items: 100 },
        { push_deliveries: 0, notifications: 0, collection_items: 0 },
      ]);
      expect((await round()).wrote).toBe(0);
    },
  );

  it("completes a leased push whose row was deleted as nothing", async () => {
    const { h, alice, bob } = await world();
    await subscriptions(h, bob.id, 1);
    const collection = await seedCollection(h, alice.id, 1);
    const item = await seedItem(h, collection, 0, bob.id, 1);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { item }), 3);
    const [push] = await sql<{ id: string; lease_token: string | null }>(
      h.store,
      "UPDATE push_deliveries SET state = 'leased', lease_token = 'held' RETURNING CAST(id AS TEXT) AS id, lease_token",
    );
    const input = { credential: await credential(alice), collection, item, now: NOW };
    expect((await measured(h, (s) => removeCollectionItem.run(s, input))).answer).toEqual({
      status: "ok",
      value: "ok",
    });
    const lease = { id: push!.id, leaseToken: "held", now: NOW };
    const settled = await runInDurableObject(h.store, (_instance, state) => ({
      confirmed: confirmPush.run(state.storage.sql, lease),
      completed: completePush.run(state.storage.sql, { ...lease, outcome: { kind: "delivered", status: 201 } }),
    }));
    expect(settled).toEqual({ confirmed: null, completed: { status: "stale", nextDueAt: null } });
    expect(await backlog(h)).toBe(0);
  });
});

it(
  "purges a remote account's collection rows child-first, within PURGE_BATCH a batch",
  { timeout: 60_000 },
  async () => {
    const { h, alice, bob } = await world();
    const carol = await remoteAccount(h.store, "carol");
    const [{ uri }] = (await sql<{ uri: string }>(h.store, "SELECT uri FROM accounts WHERE id = ?", carol)) as [
      { uri: string },
    ];
    await subscriptions(h, bob.id, 600);
    const own = await seedCollection(h, alice.id, 1);
    const membership = await seedItem(h, own, 0, carol, 1);
    await sql(
      h.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
		VALUES (?, ?, 0, 'c', 0, 1, 'https://remote.example/c/2', ?, ?)`,
      collectionId(2),
      carol,
      T,
      T,
    );
    const theirs = await seedItem(h, collectionId(2), 1, null, 0);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { item: membership }), 600);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { item: theirs }), 200);
    await pushes(h, await seedNotification(h, bob.id, alice.id, { collection: collectionId(2) }), 200);
    const batches: number[] = [];
    for (let n = 0; n < 10; n++) {
      const { answer: more, wrote } = await measured(h, (s) => purgeBatch(new Db(s), uri, NOW));
      batches.push(wrote);
      if (!more) {
        break;
      }
    }
    expect(batches.length).toBeGreaterThan(2);
    expect(batches.every((wrote) => wrote <= PURGE_BATCH)).toBe(true);
    expect(await sql(h.store, "SELECT count(*) AS n FROM accounts WHERE id = ?", carol)).toEqual([{ n: 0 }]);
    expect(await sql(h.store, "SELECT type, count(*) AS n FROM notifications GROUP BY type")).toEqual([]);
    expect(await backlog(h)).toBe(0);
    expect(await sql(h.store, "SELECT id FROM collections")).toEqual([{ id: own }]);
  },
);

// RES-4, RES-7.
describe("the stored bound of collection notifications (2-T9)", () => {
  const [COLLECTION, ITEM] = ["200000000000000001", "300000000000000001"];
  const CASES = [
    ["notifications_collection_item", "added_to_collection", ITEM, null, /notifications\.collection_item_id\b/],
    [
      "notifications_collection",
      "collection_update",
      null,
      COLLECTION,
      /notifications\.collection_id, notifications\.account_id\b/,
    ],
  ] as const;

  it.each([600, 6_000])(
    "refuses a restore of %i notifications of one item, or of one collection and recipient",
    async (n) => {
      for (const [index, type, item, collection, key] of CASES) {
        const store = await accessAdminStore();
        const owner = await seedAccount(store, { username: "owner", email: "owner@example.com" });
        const member = await seedAccount(store, { username: "member", email: "member@example.com" });
        await sql(
          store,
          `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
				VALUES (?1, ?2, 1, 'c', 0, 1, ?3, ?3)`,
          COLLECTION,
          owner,
          T,
        );
        await sql(
          store,
          `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
				VALUES (?1, ?2, ?3, 1, 1, ?4, ?4)`,
          ITEM,
          COLLECTION,
          member,
          T,
        );
        const notified = (from: string) =>
          sql(
            store,
            `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, collection_id, created_at)
					VALUES (?, ?, ?, ?, ?, ?)`,
            member,
            type,
            from,
            item,
            collection,
            T,
          );
        await notified(owner);
        const within = await migratedStore();
        await copyConfig(store, within);
        expect((await importViaRpc(within, (await dumpViaRpc(store)).text)).report).toMatchObject({ ok: true });
        await sql(store, `DROP INDEX ${index}`);
        await sql(
          store,
          `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
				INSERT INTO accounts (id, uri, username, domain)
				SELECT printf('9%017d', i), 'https://remote.test/users/r' || i, 'r' || i, 'remote.test' FROM k`,
          n - 1,
        );
        await sql(
          store,
          `INSERT INTO notifications (account_id, type, from_account_id, collection_item_id, collection_id, created_at)
				SELECT ?1, ?2, id, ?3, ?4, ?5 FROM accounts WHERE domain = 'remote.test'`,
          member,
          type,
          item,
          collection,
          T,
        );
        expect(await sql(store, "SELECT count(*) AS n FROM notifications WHERE type = ?", type)).toEqual([{ n }]);
        const target = await migratedStore();
        await copyConfig(store, target);
        await expect(importViaRpc(target, (await dumpViaRpc(store)).text), `${type} ${n}`).rejects.toThrow(
          new RegExp(`UNIQUE constraint failed: ${key.source}`),
        );
      }
    },
    600_000,
  );
});

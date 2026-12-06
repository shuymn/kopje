import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { RETRACTION_TTL_MS } from "../src/domain/retractions";
import { seedAccount, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { migratedStore } from "./helpers";

// Migration 0118_feature_grant_guard (ID-9): no delete of a local member's accepted row in a remote collection without
// evidence the grant ended.

const NAMES = MIGRATIONS.map((m) => m.name);
const OWNER = "https://mastodon.example/users/owner";
const COLLECTION = `${OWNER}/collections/1`;
const CREATED = new Date(NOW).toISOString();
const REFUSED_ITEM = "collection_items: a local member's grant ends only with evidence";
const REFUSED_COLLECTION = "collections: a local member's grant ends only with evidence";

type World = { store: Awaited<ReturnType<typeof migratedStore>>; member: string; owner: string; other: string };

async function world(state = 1, local = 0): Promise<World> {
  const store = await migratedStore();
  const member = await seedAccount(store, { username: "alice" });
  const owner = await seedAccount(store, { username: "owner", domain: "mastodon.example" });
  const other = await seedAccount(store, { username: "bob", domain: "other.example" });
  await sql(
    store,
    `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
		VALUES ('100000000000000001', ?1, ?2, 'c', 0, 1, CASE WHEN ?2 = 0 THEN ?3 END, ?4, ?4)`,
    owner,
    local,
    COLLECTION,
    CREATED,
  );
  await sql(
    store,
    `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
		VALUES ('200000000000000001', '100000000000000001', ?1, ?2, 1, ?3, ?3),
			('200000000000000002', '100000000000000001', ?4, 1, 2, ?3, ?3)`,
    member,
    state,
    CREATED,
    other,
  );
  return { store, member, owner, other };
}

async function refusal(store: World["store"], statement: string, ...params: (string | number)[]) {
  try {
    await sql(store, statement, ...params);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const rows = (w: World) => sql<{ id: string }>(w.store, "SELECT id FROM collection_items ORDER BY id");
const deleteMemberRow = "DELETE FROM collection_items WHERE id = '200000000000000001'";
const deleteCollection = "DELETE FROM collections WHERE id = '100000000000000001'";

describe("0118_feature_grant_guard", () => {
  it("follows 0117_retraction_counts and is declared foreignKeys: 'unchanged'", () => {
    const at = NAMES.indexOf("0118_feature_grant_guard");
    expect(NAMES[at - 1]).toBe("0117_retraction_counts");
    expect(MIGRATIONS[at]?.foreignKeys).toBe("unchanged");
  });

  it("refuses a delete of a local member's accepted row in a remote collection with no evidence", async () => {
    const w = await world();
    expect(await refusal(w.store, deleteMemberRow)).toContain(REFUSED_ITEM);
    expect(await refusal(w.store, "DELETE FROM collection_items WHERE collection_id = '100000000000000001'")).toContain(
      REFUSED_ITEM,
    );
    expect(await rows(w)).toEqual([{ id: "200000000000000001" }, { id: "200000000000000002" }]);
    expect(await refusal(w.store, "DELETE FROM collection_items WHERE id = '200000000000000002'")).toBeNull();
  });

  it("refuses a delete of the collection holding it, whose cascade the item trigger cannot see", async () => {
    const w = await world();
    expect(await refusal(w.store, deleteCollection)).toContain(REFUSED_COLLECTION);
    expect(await rows(w)).toHaveLength(2);
  });

  it("lets a retired row go, and the collection that holds only retired local rows", async () => {
    const w = await world(3);
    expect(await refusal(w.store, deleteMemberRow)).toBeNull();
    const v = await world(3);
    expect(await refusal(v.store, deleteCollection)).toBeNull();
  });

  it("lets the rows and the collection go once the owner's deletion has begun", async () => {
    const w = await world();
    await sql(w.store, "UPDATE accounts SET deleted_at = ? WHERE id = ?", CREATED, w.owner);
    expect(await refusal(w.store, deleteMemberRow)).toBeNull();
    const v = await world();
    await sql(v.store, "UPDATE accounts SET deleted_at = ? WHERE id = ?", CREATED, v.owner);
    expect(await refusal(v.store, deleteCollection)).toBeNull();
    expect(await rows(v)).toEqual([]);
  });

  it("lets the collection go under its Remove's mark for its uri, and no retraction or other mark", async () => {
    const w = await world();
    const mark = (value: string) =>
      sql(w.store, "INSERT OR REPLACE INTO kopje_state (name, value) VALUES ('collection_removal', ?)", value);
    await sql(
      w.store,
      "INSERT INTO inbound_retractions (actor_uri, target_uri, expires_at) VALUES (?, ?, ?)",
      OWNER,
      COLLECTION,
      NOW + RETRACTION_TTL_MS,
    );
    expect(await refusal(w.store, deleteCollection)).toContain(REFUSED_COLLECTION);
    await mark(`${OWNER}/collections/2`);
    expect(await refusal(w.store, deleteCollection)).toContain(REFUSED_COLLECTION);
    await mark(COLLECTION);
    expect(await refusal(w.store, deleteMemberRow)).toContain(REFUSED_ITEM);
    expect(await refusal(w.store, deleteCollection)).toBeNull();
    expect(await rows(w)).toEqual([]);
  });

  it("lets the rows and the collection go under an import reset's mark", async () => {
    const w = await world();
    await sql(w.store, "INSERT INTO kopje_state (name, value) VALUES ('import_reset_step', 'i')");
    expect(await refusal(w.store, deleteMemberRow)).toBeNull();
    const v = await world();
    await sql(v.store, "INSERT INTO kopje_state (name, value) VALUES ('import_reset_step', 'i')");
    expect(await refusal(v.store, deleteCollection)).toBeNull();
  });

  it("lets the cascade of the member's or the owner's account row through", async () => {
    const w = await world();
    expect(await refusal(w.store, "DELETE FROM local_accounts WHERE account_id = ?", w.member)).toBeNull();
    expect(await refusal(w.store, "DELETE FROM accounts WHERE id = ?", w.member)).toBeNull();
    expect(await rows(w)).toEqual([{ id: "200000000000000002" }]);
    const v = await world();
    expect(await refusal(v.store, "DELETE FROM accounts WHERE id = ?", v.owner)).toBeNull();
    expect(await sql(v.store, "SELECT id FROM collections")).toEqual([]);
  });

  // A local collection is its local owner's to change (Mastodon's own rules): the guard is about a remote owner's.
  it("leaves a local collection's rows to its owner", async () => {
    const w = await world(1, 1);
    expect(await refusal(w.store, deleteMemberRow)).toBeNull();
  });

  it("plans each of the triggers' subqueries as a search by the index it names", async () => {
    const text = MIGRATIONS.find((m) => m.name === "0118_feature_grant_guard")!.sql;
    const subqueries = [...text.matchAll(/EXISTS \((SELECT [^;]*?)\)\n *(?:AND|BEGIN)/g)].map((m) =>
      m[1]!.replaceAll(/OLD\.\w+/g, "'x'"),
    );
    expect(subqueries).toHaveLength(6);
    const w = await world();
    await runInDurableObject(w.store, (_instance, state) => {
      for (const query of subqueries) {
        const details = state.storage.sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
          .toArray()
          .map((row) => row.detail);
        expect([query, details.every((d) => /^SEARCH \w+ USING (INDEX \w+|PRIMARY KEY) \(/.test(d))]).toEqual([
          query,
          true,
        ]);
      }
    });
  });

  // RES-7 under stale statistics.
  it("reads as many rows at each delete with 1,000 unrelated local members joined after the statistics as with 25", async () => {
    const grow = (store: World["store"], members: number) =>
      runInDurableObject(store, (_instance, state) => {
        const run = (query: string, ...params: SqlStorageValue[]) => void state.storage.sql.exec(query, ...params);
        run(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO accounts (id, uri, username, domain)
					SELECT CAST(300000000000000000 + i AS TEXT), 'https://kopje.example/users/m' || i, 'm' || i, NULL FROM n`,
          members,
        );
        run(
          `INSERT INTO accounts (id, uri, username, domain)
					VALUES ('300000000000001000', 'https://other.example/users/carol', 'carol', 'other.example')`,
        );
        run(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 / 25 - 1)
					INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
					SELECT CAST(110000000000000000 + i AS TEXT), '300000000000001000', 0, 'd', 0, 1,
						'https://other.example/users/carol/collections/' || i, ?2, ?2 FROM n`,
          members,
          CREATED,
        );
        run(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
					INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
					SELECT CAST(400000000000000000 + i AS TEXT), CAST(110000000000000000 + i / 25 AS TEXT),
						CAST(300000000000000000 + i AS TEXT), 1, i % 25 + 1, ?2, ?2 FROM n`,
          members,
          CREATED,
        );
      });
    const reads = async (
      members: number,
      guarded: boolean,
      prepare: (w: World) => Promise<unknown>,
      statement: string,
    ) => {
      const w = await world();
      await prepare(w);
      if (!guarded) {
        await sql(w.store, "DROP TRIGGER collection_items_grant_guard");
        await sql(w.store, "DROP TRIGGER collections_grant_guard");
      }
      await sql(w.store, "ANALYZE");
      await grow(w.store, members);
      return runInDurableObject(w.store, (_instance, state) => {
        const cursor = state.storage.sql.exec(statement);
        cursor.toArray();
        return cursor.rowsRead;
      });
    };
    const share = async (members: number, prepare: (w: World) => Promise<unknown>, statement: string) =>
      (await reads(members, true, prepare, statement)) - (await reads(members, false, prepare, statement));
    const tombstone = (w: World) => sql(w.store, "UPDATE accounts SET deleted_at = ? WHERE id = ?", CREATED, w.owner);
    const marked = (w: World) =>
      sql(w.store, "INSERT INTO kopje_state (name, value) VALUES ('collection_removal', ?)", COLLECTION);
    const retired = (w: World) => sql(w.store, "UPDATE collection_items SET state = 3 WHERE account_id = ?", w.member);
    const none = async () => {};
    const cases: [string, (w: World) => Promise<unknown>, string][] = [
      ["the member's row under the owner's deletion", tombstone, deleteMemberRow],
      ["the collection under the owner's deletion", tombstone, deleteCollection],
      ["the collection under its Remove's mark", marked, deleteCollection],
      ["the collection whose every row it walks", retired, deleteCollection],
      ["a remote member's row", none, "DELETE FROM collection_items WHERE id = '200000000000000002'"],
    ];
    for (const [name, prepare, statement] of cases) {
      const few = await share(25, prepare, statement);
      expect([name, await share(1_000, prepare, statement)]).toEqual([name, few]);
    }
  }, 120_000);
});

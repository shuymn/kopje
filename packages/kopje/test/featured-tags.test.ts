import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import type { DeliveryOutcome } from "../src/domain/deliveries";
import {
  accountFeaturedTags,
  deleteFeaturedTag,
  MAX_FEATURED_TAGS,
  REMOVE_SPELLING_BYTES,
  REMOVE_SPELLING_UNITS,
  unfeatureTag,
} from "../src/domain/featured-tags";
import { TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { normalizeTag } from "../src/domain/tag-name";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, bearer, json, settle, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { BUILD, claimSent } from "./helpers";
import {
  appToken,
  observedSql,
  type PlannedStatement,
  plannedRun,
  plannedSql,
  remoteAccounts,
  rowsRead,
  scansOf,
  scopedToken,
  type SqlRow,
  staleStatistics,
} from "./read-helpers";
import { act, community, getJson, outbound, post, remoteAccount, remoteFollows, type User } from "./status-helpers";

// Featured hashtags (Mastodon 4.5's FeaturedTag, FeaturedTagsController, FeaturedTags::SuggestionsController,
// Accounts::FeaturedTagsController and TagsController#feature and #unfeature): the endpoints, their errors, the counts
// kept as statuses come and go, the Add and Remove sent to followers, and the work each read does (RES-7).

type FeaturedTag = { id: string; name: string; url: string; statuses_count: string; last_status_at: string | null };
type Tag = { name: string; following?: boolean; featuring?: boolean };

const TODAY = new Date(NOW).toISOString().slice(0, 10);

async function feature(h: ApiHarness, user: User, name: string): Promise<Response> {
  return act(h, user, "/api/v1/featured_tags", { name });
}

async function featured(h: ApiHarness, user: User): Promise<FeaturedTag[]> {
  return (await getJson<FeaturedTag[]>(h, "/api/v1/featured_tags", user.token)).body;
}

function send(h: ApiHarness, user: User, method: string, path: string) {
  return h.request(path, bearer(user.token, { method }));
}

describe("featured hashtags", () => {
  it("features a hashtag with the counts of the account’s public and unlisted statuses, as REST::FeaturedTagSerializer", async () => {
    const h = await community(["alice", "bob"]);
    const { alice, bob } = h.users;
    await post(h, alice, { status: "#Cats one", visibility: "public" });
    await post(h, alice, { status: "#cats two", visibility: "unlisted" });
    await post(h, alice, { status: "#cats three", visibility: "private" });
    await post(h, alice, { status: "#cats four", visibility: "direct" });
    await post(h, bob, { status: "#cats elsewhere", visibility: "public" });
    const response = await feature(h, alice, "#Cats ");
    expect(response.status).toBe(200);
    const created = await response.json<FeaturedTag>();
    expect(created).toEqual({
      id: expect.stringMatching(/^\d{18}$/),
      name: "Cats",
      url: "https://kopje.test/@alice/tagged/cats",
      statuses_count: "2",
      last_status_at: TODAY,
    });
    // The same spelling again answers the same; another spelling of the hashtag is taken.
    expect(await (await feature(h, alice, "Cats")).json()).toEqual(created);
    const taken = await feature(h, alice, "cats");
    expect([taken.status, await taken.json()]).toEqual([
      422,
      { error: "Validation failed: Tag has already been taken" },
    ]);
    expect(await featured(h, alice)).toEqual([created]);
    expect(await featured(h, bob)).toEqual([]);
    // An unused hashtag starts at zero, with no date.
    expect(await (await feature(h, alice, "dogs")).json()).toMatchObject({ statuses_count: "0", last_status_at: null });
    expect((await featured(h, alice)).map((tag) => tag.name)).toEqual(["Cats", "dogs"]);
  });

  it("refuses an invalid or missing name, and a hashtag beyond the limit, with Mastodon’s messages", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const invalid = await feature(h, alice, "a-b");
    expect([invalid.status, await invalid.json()]).toEqual([422, { error: "Validation failed: Name is invalid" }]);
    const blank = await feature(h, alice, "#");
    expect([blank.status, await blank.json()]).toEqual([422, { error: "Validation failed: Name can't be blank" }]);
    const missing = await act(h, alice, "/api/v1/featured_tags", {});
    expect([missing.status, await missing.json()]).toEqual([
      400,
      { error: "param is missing or the value is empty: name" },
    ]);
    // Ten, Mastodon's limit (FeaturedTag::LIMIT), written out so that a change of MAX_FEATURED_TAGS fails here.
    for (let i = 0; i < 10; i++) {
      expect((await feature(h, alice, `t${i}`)).status).toBe(200);
    }
    const over = await feature(h, alice, "cats");
    expect([over.status, await over.json()]).toEqual([
      422,
      { error: "Validation failed: You have already featured the maximum number of hashtags" },
    ]);
    const overByTag = await act(h, alice, "/api/v1/tags/cats/feature");
    expect(overByTag.status).toBe(422);
    // One already featured still answers.
    expect((await act(h, alice, "/api/v1/tags/t0/feature")).status).toBe(200);
  });

  it("deletes the viewer’s own featured hashtag only", async () => {
    const h = await community(["alice", "bob"]);
    const { alice, bob } = h.users;
    const created = await (await feature(h, alice, "cats")).json<FeaturedTag>();
    expect((await send(h, bob, "DELETE", `/api/v1/featured_tags/${created.id}`)).status).toBe(404);
    const deleted = await send(h, alice, "DELETE", `/api/v1/featured_tags/${created.id}`);
    expect([deleted.status, await deleted.json()]).toEqual([200, {}]);
    expect(await featured(h, alice)).toEqual([]);
    expect((await send(h, alice, "DELETE", `/api/v1/featured_tags/${created.id}`)).status).toBe(404);
  });

  it("features and unfeatures through the hashtag, answering with the Tag", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const tag = await (await act(h, alice, "/api/v1/tags/Cats/feature")).json<Tag>();
    expect(tag).toMatchObject({ name: "cats", following: false, featuring: true });
    expect(await featured(h, alice)).toMatchObject([{ name: "cats" }]);
    expect((await getJson<Tag>(h, "/api/v1/tags/cats", alice.token)).body.featuring).toBe(true);
    expect((await (await act(h, alice, "/api/v1/tags/cats/feature")).json<Tag>()).featuring).toBe(true);
    expect((await (await act(h, alice, "/api/v1/tags/cats/unfeature")).json<Tag>()).featuring).toBe(false);
    expect(await featured(h, alice)).toEqual([]);
    expect((await act(h, alice, "/api/v1/tags/cats/unfeature")).status).toBe(200);
    expect((await act(h, alice, "/api/v1/tags/a-b/feature")).status).toBe(404);
  });

  it("lists the most used first", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    await feature(h, alice, "few");
    await feature(h, alice, "many");
    await post(h, alice, { status: "#many #few", visibility: "public" });
    await post(h, alice, { status: "#many", visibility: "public" });
    expect((await featured(h, alice)).map((tag) => [tag.name, tag.statuses_count])).toEqual([
      ["many", "2"],
      ["few", "1"],
    ]);
  });

  // An imported count ranks as it presents (presentedCountSql, RES-2): a TEXT or a count past MAX_ACCOUNT_COUNT, which
  // SQLite would order above every integer, is 0, after any real count; ties by id.
  it("ranks an imported count as it presents it", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    for (const [i, [name, count]] of (
      [
        ["text", "x"],
        ["twelve", "12"],
        ["huge", "1152921504606846976"],
        ["three", "3"],
      ] as const
    ).entries()) {
      await sql(
        h.store,
        `INSERT INTO featured_tags (id, account_id, name, display_name, statuses_count)
				VALUES (?, ?, ?, ?, CAST(? AS TEXT))`,
        String(800_000_000_000_000_001n + BigInt(i)),
        alice.id,
        name,
        name,
        count,
      );
    }
    // The guarded branch: as stored, the raw column ranks the TEXT and the huge count first.
    expect(
      (
        await sql<{ name: string }>(
          h.store,
          "SELECT name FROM featured_tags WHERE account_id = ? ORDER BY statuses_count DESC, id",
          alice.id,
        )
      ).map((row) => row.name),
    ).toEqual(["text", "huge", "twelve", "three"]);
    expect((await featured(h, alice)).map((tag) => [tag.name, tag.statuses_count])).toEqual([
      ["twelve", "12"],
      ["three", "3"],
      ["text", "0"],
      ["huge", "0"],
    ]);
  });

  it("keeps the counts as statuses are posted, edited and deleted (FeaturedTag#increment, #decrement)", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const counts = async () => {
      const [tag] = await featured(h, alice);
      const row = await sql<{ statuses_count: number; last_status_at: string | null }>(
        h.store,
        "SELECT statuses_count, last_status_at FROM featured_tags",
      );
      return { shown: tag?.statuses_count, ...row[0] };
    };
    const first = await post(h, alice, { status: "#cats 1", visibility: "public" });
    await feature(h, alice, "cats");
    const firstAt = (await counts()).last_status_at;
    expect(await counts()).toMatchObject({ shown: "1", statuses_count: 1 });

    // Private, direct and boosts do not count; untagged statuses neither.
    await post(h, alice, { status: "#cats private", visibility: "private" });
    await post(h, alice, { status: "#cats direct", visibility: "direct" });
    await post(h, alice, { status: "plain", visibility: "public" });
    await act(h, alice, `/api/v1/statuses/${first.id}/reblog`);
    expect(await counts()).toMatchObject({ statuses_count: 1, last_status_at: firstAt });

    const second = await post(h, alice, { status: "#cats 2", visibility: "unlisted" });
    const secondAt = (
      await sql<{ published_at: string }>(h.store, "SELECT published_at FROM statuses WHERE id = ?", second.id)
    )[0]?.published_at;
    expect(await counts()).toMatchObject({ statuses_count: 2, last_status_at: secondAt });

    // An edit that removes the hashtag from the newest moves the time back to the one before it; adding it back counts
    // it again.
    const edit = (id: string, status: string) =>
      h.request(`/api/v1/statuses/${id}`, bearer(alice.token, json({ status }, { method: "PUT" })));
    expect((await edit(second.id, "no tag")).status).toBe(200);
    expect(await counts()).toMatchObject({ statuses_count: 1, last_status_at: firstAt });
    expect((await edit(second.id, "#cats again")).status).toBe(200);
    expect(await counts()).toMatchObject({ statuses_count: 2, last_status_at: secondAt });
    // An edit that keeps it changes nothing.
    expect((await edit(second.id, "#Cats still")).status).toBe(200);
    expect(await counts()).toMatchObject({ statuses_count: 2, last_status_at: secondAt });

    // Deleting the newest moves the time back; deleting an older one keeps it; the last leaves none.
    expect((await send(h, alice, "DELETE", `/api/v1/statuses/${second.id}`)).status).toBe(200);
    await settle(h.store);
    expect(await counts()).toMatchObject({ statuses_count: 1, last_status_at: firstAt });
    expect((await send(h, alice, "DELETE", `/api/v1/statuses/${first.id}`)).status).toBe(200);
    await settle(h.store);
    expect(await counts()).toMatchObject({ shown: "0", statuses_count: 0, last_status_at: null });
  });

  it("keeps the time of another status published at the same moment when one is deleted or untagged", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // Both posts are published at the harness's fixed time.
    const first = await post(h, alice, { status: "#cats 1", visibility: "public" });
    await post(h, alice, { status: "#cats 2", visibility: "public" });
    await feature(h, alice, "cats");
    const counts = async () =>
      (
        await sql<{ statuses_count: number; last_status_at: string | null }>(
          h.store,
          "SELECT statuses_count, last_status_at FROM featured_tags",
        )
      )[0];
    const at = (await counts())?.last_status_at;
    expect(at).not.toBeNull();
    const edited = await h.request(
      `/api/v1/statuses/${first.id}`,
      bearer(alice.token, json({ status: "no tag" }, { method: "PUT" })),
    );
    expect(edited.status).toBe(200);
    expect(await counts()).toEqual({ statuses_count: 1, last_status_at: at });
    const back = await h.request(
      `/api/v1/statuses/${first.id}`,
      bearer(alice.token, json({ status: "#cats back" }, { method: "PUT" })),
    );
    expect(back.status).toBe(200);
    expect(await counts()).toEqual({ statuses_count: 2, last_status_at: at });
    expect((await send(h, alice, "DELETE", `/api/v1/statuses/${first.id}`)).status).toBe(200);
    await settle(h.store);
    expect(await counts()).toEqual({ statuses_count: 1, last_status_at: at });
  });

  it("suggests the hashtags more than one of the viewer’s statuses carries, unfeatured, the most used first", async () => {
    const h = await community(["alice", "bob"]);
    const { alice, bob } = h.users;
    await post(h, alice, { status: "#b #c #featured", visibility: "public" });
    await post(h, alice, { status: "#c #a", visibility: "direct" });
    await post(h, alice, { status: "#c #featured", visibility: "private" });
    await post(h, bob, { status: "#bob #bob2 #bob3", visibility: "public" });
    await feature(h, alice, "featured");
    await act(h, alice, "/api/v1/tags/a/follow");
    const { status, body } = await getJson<Tag[]>(h, "/api/v1/featured_tags/suggestions", alice.token);
    expect(status).toBe(200);
    // a and b are on one status each; featured is on two but featured; bob's are not the viewer's.
    expect(body.map((tag) => [tag.name, tag.following, tag.featuring])).toEqual([["c", false, false]]);
    await post(h, alice, { status: "#a #b", visibility: "public" });
    const again = await getJson<Tag[]>(h, "/api/v1/featured_tags/suggestions", alice.token);
    expect(again.body.map((tag) => [tag.name, tag.following, tag.featuring])).toEqual([
      ["c", false, false],
      ["a", true, false],
      ["b", false, false],
    ]);
  });

  it("shows an account’s featured hashtags to anyone, none of an unavailable account, and 404 for no account", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const created = await (await feature(h, alice, "cats")).json<FeaturedTag>();
    expect(await getJson(h, `/api/v1/accounts/${alice.id}/featured_tags`)).toEqual({ status: 200, body: [created] });
    const remote = await remoteAccount(h.store, "carol");
    expect(await getJson(h, `/api/v1/accounts/${remote}/featured_tags`)).toEqual({ status: 200, body: [] });
    expect(await getJson(h, "/api/v1/accounts/999999999999999999/featured_tags")).toEqual({
      status: 404,
      body: { error: "Record not found" },
    });
    await sql(h.store, "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?", "2026-01-01", alice.id);
    expect(await getJson(h, `/api/v1/accounts/${alice.id}/featured_tags`)).toEqual({ status: 200, body: [] });
  });

  it("takes the scopes Mastodon asks for, and a user (AUTH-2)", async () => {
    const h = await community(["alice"]);
    for (const scope of ["read:accounts", "read"]) {
      const token = await scopedToken(h, scope);
      expect((await h.request("/api/v1/featured_tags", bearer(token))).status).toBe(200);
      expect((await h.request("/api/v1/featured_tags/suggestions", bearer(token))).status).toBe(200);
    }
    expect((await h.request("/api/v1/featured_tags", bearer(await scopedToken(h, "write")))).status).toBe(403);
    expect((await h.request("/api/v1/featured_tags", bearer(await appToken(h)))).status).toBe(422);
    for (const scope of ["write:accounts", "write"]) {
      const created = await h.request(
        "/api/v1/featured_tags",
        bearer(await scopedToken(h, scope), json({ name: scope.replace(":", "") })),
      );
      expect(created.status).toBe(200);
    }
    const readOnly = bearer(await scopedToken(h, "read"), json({ name: "x" }));
    expect((await h.request("/api/v1/featured_tags", readOnly)).status).toBe(403);
    expect((await h.request("/api/v1/featured_tags", json({}))).status).toBe(401);
  });

  it("reads the account’s featured hashtags, not its statuses (RES-7)", async () => {
    const measure = async (statuses: number) => {
      const h = await community(["alice"]);
      const { alice } = h.users;
      for (let i = 0; i < MAX_FEATURED_TAGS; i++) {
        await feature(h, alice, `t${i}`);
      }
      await sql(
        h.store,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT CAST(300000000000000000 + i AS TEXT), 'https://kopje.test/ap/o/s' || i, ?1, 'public', '2026-01-01T00:00:00.000Z'
				FROM n`,
        alice.id,
        statuses,
      );
      await sql(h.store, "INSERT INTO status_tags (status_id, name, public) SELECT id, 't0', 1 FROM statuses");
      return rowsRead(h, accountFeaturedTags, {
        id: alice.id,
        present: { origin: "https://kopje.test" },
        credential: null,
      });
    };
    const few = await measure(20);
    const many = await measure(2000);
    expect(many).toBeLessThanOrEqual(few + 10);
  }, 60_000);
});

describe("a remote account's featured hashtags with stale statistics (RES-7)", () => {
  it("counts its window by status id, the statuses grown after ANALYZE", async () => {
    const h = await community(["alice"]);
    const carol = await remoteAccount(h.store, "carol");
    const dave = await remoteAccount(h.store, "dave");
    // Statuses of `account` from `base`, each tagged #cats.
    const statuses = async (account: string, base: bigint, n: number) => {
      await sql(
        h.store,
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?3 - 1)
				INSERT INTO statuses (id, uri, account_id, visibility, published_at)
				SELECT CAST(?2 + i AS TEXT), 'https://remote.example/o/' || (?2 + i), ?1, 'public', '2026-01-01T00:00:00.000Z' FROM n`,
        account,
        String(base),
        n,
      );
      await sql(
        h.store,
        "INSERT INTO status_tags (status_id, name) SELECT id, 'cats' FROM statuses WHERE account_id = ?1 AND id >= ?2",
        account,
        String(base),
      );
    };
    await statuses(carol, 300000000000000000n, 3);
    await sql(
      h.store,
      "INSERT INTO featured_tags (id, account_id, name, display_name) VALUES ('400000000000000000', ?1, 'cats', 'Cats')",
      carol,
    );
    const run = () =>
      plannedRun(h, /featured_tags f\b/, accountFeaturedTags, {
        id: carol,
        present: { origin: "https://kopje.test" },
        credential: null,
      });
    const { before, after } = await staleStatistics(h, {
      capture: () => run(),
      grow: async () => {
        await statuses(dave, 500000000000000000n, 20_000);
        // Other remote accounts' featured hashtags.
        await remoteAccounts(h, 10, 100);
        await sql(
          h.store,
          `INSERT INTO featured_tags (id, account_id, name, display_name)
					SELECT CAST(410000000000000000 + rowid AS TEXT), id, 'cats', 'Cats' FROM accounts WHERE domain LIKE 'd%'`,
        );
      },
    });
    expect(after.result).toEqual(before.result);
    expect(after.result).toMatchObject({
      status: "ok",
      value: [{ name: "Cats", statuses_count: "3", last_status_at: "2026-01-01" }],
    });
    expect(after.plans).toHaveLength(1);
    const { plan, rows } = after.plans[0]!;
    // The count and the newest: each window through statuses_account, each status of it by id.
    expect(plan.filter((d) => d === "SEARCH s USING INDEX sqlite_autoindex_statuses_1 (id=?)")).toHaveLength(2);
    expect(
      plan.filter((d) => /^SEARCH statuses USING (COVERING )?INDEX statuses_account \(account_id=\?\)$/.test(d)),
    ).toHaveLength(2);
    // The account's hashtags in id order through featured_tags_account_id, each candidate's row read for its key
    // (featuredKeyShownSql), then each row by its id.
    expect(plan).toContain("SEARCH featured_tags USING INDEX featured_tags_account_id (account_id=?)");
    expect(plan).toContain("SEARCH f USING INDEX sqlite_autoindex_featured_tags_1 (id=?)");
    expect(scansOf(plan, ["f", "a", "s", "statuses"])).toEqual([]);
    // One entry past the account's own in each index at most.
    expect(rows - before.plans[0]!.rows).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("featured hashtags over ActivityPub", () => {
  async function setup() {
    const h = await community(["alice"]);
    const fan = await remoteAccount(h.store, "fan", "fans.example");
    await remoteFollows(h.store, fan, h.users.alice.id);
    return h;
  }

  it("sends the followers an Add when a hashtag is featured and a Remove when it no longer is", async () => {
    const h = await setup();
    const { alice } = h.users;
    await feature(h, alice, "Cats");
    await act(h, alice, "/api/v1/tags/dogs/feature");
    await act(h, alice, "/api/v1/tags/cats/unfeature");
    const created = (await getJson<FeaturedTag[]>(h, "/api/v1/featured_tags", alice.token)).body[0];
    await send(h, alice, "DELETE", `/api/v1/featured_tags/${created?.id ?? ""}`);
    const actor = "https://kopje.test/ap/users/alice";
    const sent = (await outbound(h.store))
      .filter(({ activity }) => activity.type !== "Update")
      .map(({ activity, audience }) => ({ activity, audience }));
    const change = (type: string, name: string, href: string) => ({
      activity: {
        "@context": ["https://www.w3.org/ns/activitystreams", { Hashtag: "as:Hashtag" }],
        id: expect.stringMatching(new RegExp(`^${actor}#featured_tags/\\d{18}$`)),
        type,
        actor,
        target: `${actor}/collections/featured`,
        object: { type: "Hashtag", href: `https://kopje.test/@alice/tagged/${href}`, name },
      },
      audience: { followers: true, accounts: [] },
    });
    expect(sent).toEqual([
      change("Add", "#Cats", "cats"),
      change("Add", "#dogs", "dogs"),
      change("Remove", "#Cats", "cats"),
      change("Remove", "#dogs", "dogs"),
    ]);
    // The Hashtags as stored, byte for byte (ActivityPub::HashtagSerializer's order).
    const stored = await sql<{ body: string }>(
      h.store,
      "SELECT body FROM outbound_activities WHERE json_extract(body, '$.activity.type') IN ('Add', 'Remove') ORDER BY id",
    );
    expect(stored.map((row) => /"object":(\{[^{}]*\})/.exec(row.body)?.[1])).toEqual([
      '{"type":"Hashtag","href":"https://kopje.test/@alice/tagged/cats","name":"#Cats"}',
      '{"type":"Hashtag","href":"https://kopje.test/@alice/tagged/dogs","name":"#dogs"}',
      '{"type":"Hashtag","href":"https://kopje.test/@alice/tagged/cats","name":"#Cats"}',
      '{"type":"Hashtag","href":"https://kopje.test/@alice/tagged/dogs","name":"#dogs"}',
    ]);
    const deliveries = await sql<{ type: string; inbox_url: string }>(
      h.store,
      `SELECT json_extract(o.body, '$.activity.type') AS type, d.inbox_url FROM deliveries d
			JOIN outbound_activities o ON o.id = d.activity_id ORDER BY d.id`,
    );
    expect(deliveries.filter((d) => d.type !== "Update").map((d) => d.inbox_url)).toEqual(
      Array(4).fill("https://fans.example/inbox"),
    );
    // Featuring again what is featured sends nothing.
    await act(h, alice, "/api/v1/tags/birds/feature");
    await act(h, alice, "/api/v1/tags/birds/feature");
    expect((await outbound(h.store)).length).toBe(6);
  });

  it("sends the actor, with its featured collections, before its first Add, once", async () => {
    const h = await setup();
    const { alice } = h.users;
    await feature(h, alice, "cats");
    await act(h, alice, "/api/v1/tags/cats/unfeature");
    await feature(h, alice, "dogs");
    const types = (await outbound(h.store)).map(({ activity }) => activity.type);
    expect(types).toEqual(["Update", "Add", "Remove", "Add"]);
    const [update] = await outbound(h.store);
    expect(update?.activity.object).toMatchObject({
      featured: "https://kopje.test/ap/users/alice/collections/featured",
      featuredTags: "https://kopje.test/ap/users/alice/collections/tags",
    });
  });

  it("sends no extra Update for an account whose actor was sent with its featured collections", async () => {
    const h = await setup();
    const { alice } = h.users;
    const edit = await h.request(
      "/api/v1/accounts/update_credentials",
      bearer(alice.token, json({ display_name: "Alice" }, { method: "PATCH" })),
    );
    expect(edit.status).toBe(200);
    expect(await sql(h.store, "SELECT featured_announced FROM local_accounts WHERE account_id = ?", alice.id)).toEqual([
      { featured_announced: 1 },
    ]);
    // The profile Update is delivered, so nothing waits that a later Update could replace.
    const claimed = await h.store.claimDeliveries(BUILD, { now: NOW, leaseToken: "drain" });
    expect(claimed.deliveries).toHaveLength(1);
    for (const delivery of claimed.deliveries) {
      await h.store.completeDelivery(BUILD, {
        id: delivery.id,
        leaseToken: "drain",
        now: NOW,
        outcome: { kind: "delivered", status: 202 },
      });
    }
    expect(await sql(h.store, "SELECT id FROM deliveries")).toEqual([]);
    await feature(h, alice, "cats");
    const queued = await sql<{ type: string }>(
      h.store,
      `SELECT json_extract(o.body, '$.activity.type') AS type FROM deliveries d
			JOIN outbound_activities o ON o.id = d.activity_id ORDER BY d.id`,
    );
    expect(queued.map((row) => row.type)).toEqual(["Add"]);
  });
});

// The Remove of a featured hashtag an import stored (#1888): its key and spelling read within their bounds (removalSql),
// the Hashtag named by `name` alone when its key cannot name the tagged route, none sent for a spelling no Add named or
// one another featured hashtag still presents, and its delivery subject the one an Add of the same hashtag has.
describe("the Remove of an imported featured hashtag", () => {
  const ACTOR = "https://kopje.test/ap/users/alice";
  const TARGET = `${ACTOR}/collections/featured`;
  let next = 0;

  async function setup() {
    const h = await community(["alice"]);
    const fan = await remoteAccount(h.store, "fan", "fans.example");
    await remoteFollows(h.store, fan, h.users.alice.id);
    return h;
  }

  // Inserts a featured row of alice with the SQL expressions `name` and `display` (?2, ?3, ?4 bound to `params`).
  type Harness = Awaited<ReturnType<typeof setup>>;

  async function imported(h: Harness, name: string, display: string, ...params: SqlStorageValue[]) {
    const id = String(800000000000000000n + BigInt(++next));
    await sql(
      h.store,
      `INSERT INTO featured_tags (id, account_id, name, display_name) VALUES (?1, ?5, ${name}, ${display})`,
      id,
      params[0] ?? null,
      params[1] ?? null,
      params[2] ?? null,
      h.users.alice.id,
    );
    return id;
  }

  // The Removes recorded: each Hashtag as its stored body holds it, and the intent's subject.
  async function removes(h: Harness) {
    const rows = await sql<{ body: string; object_uri: string | null }>(
      h.store,
      "SELECT body, object_uri FROM outbound_activities WHERE json_extract(body, '$.activity.type') = 'Remove' ORDER BY id",
    );
    return rows.map((row) => ({ object: /"object":(\{[^{}]*\})/.exec(row.body)?.[1], subject: row.object_uri }));
  }

  const deleted = async (h: Harness, id: string) => {
    const response = await send(h, h.users.alice, "DELETE", `/api/v1/featured_tags/${id}`);
    expect([id, response.status, await sql(h.store, "SELECT id FROM featured_tags WHERE id = ?", id)]).toEqual([
      id,
      200,
      [],
    ]);
  };
  const nameOnly = (name: string) => JSON.stringify({ type: "Hashtag", name });
  const subject = (key: string) => `${TARGET} https://kopje.test/@alice/tagged/${encodeURIComponent(key)}`;

  // C9, A1.
  it("names a key . or .., as TEXT or BLOB, by name alone, under the subject of its normalized spelling", async () => {
    const h = await setup();
    const ids = [
      await imported(h, "'.'", "'Dot'"),
      await imported(h, "'..'", "'Dot'"),
      await imported(h, "CAST(x'2e' AS BLOB)", "'Dot'"),
      await imported(h, "CAST(x'2e2e' AS BLOB)", "'Dot'"),
    ];
    for (const id of ids) {
      await deleted(h, id);
    }
    expect(await removes(h)).toEqual(ids.map(() => ({ object: nameOnly("#Dot"), subject: subject("dot") })));
  });

  // C10, C11, A1. Values far past what the Worker should load, which expand past the Store's value limit in an href or
  // an escaped name.
  it("removes a row whose key or spelling is oversized, sending a Remove by name or none", async () => {
    const h = await setup();
    const big = await imported(h, "replace(hex(zeroblob(1500000)), '00', 'é')", "'Big'");
    const ctl = await imported(h, "'ctl'", "replace(hex(zeroblob(1500000)), '00', char(1))");
    expect(
      await sql(
        h.store,
        "SELECT length(name) AS n, octet_length(name) AS key, octet_length(display_name) AS spelling FROM featured_tags ORDER BY id",
      ),
    ).toEqual([
      { n: 1_500_000, key: 3_000_000, spelling: 3 },
      { n: 3, key: 3, spelling: 1_500_000 },
    ]);
    await deleted(h, big);
    await deleted(h, ctl);
    // Unfeaturing by its key reads the same way.
    const again = await imported(h, "'ctl'", "replace(hex(zeroblob(1500000)), '00', char(1))");
    expect((await act(h, h.users.alice, "/api/v1/tags/ctl/unfeature")).status).toBe(200);
    expect(await sql(h.store, "SELECT id FROM featured_tags WHERE id = ?", again)).toEqual([]);
    // A sibling deleted in the same test records its Remove.
    await feature(h, h.users.alice, "cats");
    const [cats] = await featured(h, h.users.alice);
    await deleted(h, cats!.id);
    expect(await removes(h)).toEqual([
      { object: nameOnly("#Big"), subject: subject("big") },
      {
        object: JSON.stringify({ type: "Hashtag", href: "https://kopje.test/@alice/tagged/cats", name: "#cats" }),
        subject: subject("cats"),
      },
    ]);
  });

  // C12. The spellings a released writer sent in an Add go; any other does not.
  it("sends a spelling of up to REMOVE_SPELLING_UNITS well-formed code units, and none past or malformed", async () => {
    const h = await setup();
    const a = (n: number) => `replace(hex(zeroblob(${n})), '00', 'a')`;
    const sent = [
      await imported(h, a(REMOVE_SPELLING_UNITS), a(REMOVE_SPELLING_UNITS)),
      // An RC row: a key and spelling one past today's list bound.
      await imported(h, a(257), a(257)),
      // A malformed key: the spelling still goes.
      await imported(h, "CAST(x'ff' AS BLOB)", "'Bad'"),
    ];
    const refused = [
      await imported(h, "'long'", a(REMOVE_SPELLING_UNITS + 1)),
      await imported(h, "'nul'", "'a' || char(0) || 'b'"),
      await imported(h, "'bad'", "CAST(x'ff' AS BLOB)"),
      await imported(h, "'badtext'", "CAST(x'61ff' AS TEXT)"),
    ];
    // The 18,001 units are within the removal read's prefilter: the Worker refuses them.
    expect(REMOVE_SPELLING_UNITS + 1).toBeLessThanOrEqual(REMOVE_SPELLING_BYTES);
    for (const id of refused) {
      await deleted(h, id);
    }
    expect(await removes(h)).toEqual([]);
    for (const id of sent) {
      await deleted(h, id);
    }
    expect(await removes(h)).toEqual([
      { object: nameOnly(`#${"a".repeat(REMOVE_SPELLING_UNITS)}`), subject: null },
      { object: nameOnly(`#${"a".repeat(257)}`), subject: null },
      { object: nameOnly("#Bad"), subject: subject("bad") },
    ]);
  });

  // C13.
  it("sends no Remove while another featured hashtag of the account presents the same hashtag", async () => {
    const h = await setup();
    await feature(h, h.users.alice, "cats");
    const [cats] = await featured(h, h.users.alice);
    const imports = await imported(h, "'Cats'", "'Cats'");
    // The probe seeks the account's other rows by (account_id, name), once this row is deleted.
    const credential = { tokenHash: await sha256Hex(h.users.alice.token), scope: "write:accounts" as const, now: NOW };
    const run = await plannedRun(
      h,
      /SELECT 1 AS x FROM featured_tags/,
      deleteFeaturedTag,
      { id: imports, now: NOW, credential },
      true,
    );
    expect(run.result).toEqual({ status: "ok", value: true });
    expect(run.plans.map((statement) => statement.plan)).toEqual([
      [
        expect.stringMatching(
          /^SEARCH featured_tags USING (COVERING )?INDEX sqlite_autoindex_featured_tags_2 \(account_id=\? AND name=\?\)$/,
        ),
      ],
    ]);
    expect(await sql(h.store, "SELECT id FROM featured_tags WHERE id = ?", imports)).toEqual([]);
    expect(await removes(h)).toEqual([]);
    await deleted(h, cats!.id);
    expect(await removes(h)).toEqual([
      {
        object: JSON.stringify({ type: "Hashtag", href: "https://kopje.test/@alice/tagged/cats", name: "#cats" }),
        subject: subject("cats"),
      },
    ]);
  });

  // C14. A name-only Remove that gave up is superseded by a later Add of the same hashtag.
  it("refuses to retry a name-only Remove after the account features the hashtag again", async () => {
    const h = await setup();
    const id = await imported(h, "'.'", "'Dot'");
    await deleted(h, id);
    const OK: DeliveryOutcome = { kind: "delivered", status: 202 };
    const REFUSED: DeliveryOutcome = { kind: "failed", status: 403, error: "HTTP 403", permanent: true };
    const sendNext = async (outcome: DeliveryOutcome) => {
      const delivery = (await claimSent(h.store, { now: NOW, leaseToken: "x" })).deliveries[0]!;
      const [row] = await sql<{ type: string }>(
        h.store,
        `SELECT json_extract(o.body, '$.activity.type') AS type FROM deliveries d
				JOIN outbound_activities o ON o.id = d.activity_id WHERE d.id = ?`,
        delivery.id,
      );
      await h.store.completeDelivery(BUILD, { id: delivery.id, leaseToken: "x", now: NOW, outcome });
      return { id: delivery.id, type: row?.type };
    };
    expect((await sendNext(OK)).type).toBe("Update");
    const remove = await sendNext(REFUSED);
    expect(remove.type).toBe("Remove");
    await act(h, h.users.alice, "/api/v1/tags/dot/feature");
    expect(await h.store.retryDeliveries(BUILD, { ids: [remove.id], now: NOW })).toEqual({
      ok: false,
      code: "superseded",
      ids: [remove.id],
    });
  });

  // C15.
  it("sends a Remove by name alone, with no subject, when the username would not parse as the tagged route", async () => {
    for (const username of ["u/v", "u/../v", "u?x"]) {
      const h = await setup();
      await feature(h, h.users.alice, "cats");
      const [cats] = await featured(h, h.users.alice);
      await sql(h.store, "UPDATE accounts SET username = ? WHERE id = ?", username, h.users.alice.id);
      await deleted(h, cats!.id);
      expect([username, await removes(h)]).toEqual([username, [{ object: nameOnly("#cats"), subject: null }]]);
    }
  });

  // C16. What the removal read hands the Worker, on both routes, and that SQLite measures each name from the record
  // header (the Column opcode's OPFLAG_BYTELENARG, 0xC0) before loading it.
  it("reads the key and the spelling within their bounds, never whole", async () => {
    const h = await setup();
    const { alice } = h.users;
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "write:accounts" as const, now: NOW };
    const rows = [
      ["replace(hex(zeroblob(1500000)), '00', 'é')", "'Big'"],
      ["'ctl'", "replace(hex(zeroblob(1500000)), '00', char(1))"],
      ["'long'", `replace(hex(zeroblob(${REMOVE_SPELLING_UNITS + 1})), '00', 'a')`],
    ] as const;
    type Seen = { query: string; rows: SqlRow[] };
    const removal = (seen: Seen[]) => seen.filter((s) => s.query.includes("AS spelling"));
    const read: { route: string; row: SqlRow }[] = [];
    const queries = new Set<string>();
    for (const [name, display] of rows) {
      for (const route of ["delete", "unfeature"] as const) {
        const id = await imported(h, name, display);
        const seen = await runInDurableObject(h.store, (_instance, state) => {
          const seen: Seen[] = [];
          const observed = observedSql(state.storage.sql, (rows, query) => seen.push({ query, rows: [...rows] }));
          state.storage.transactionSync(() => {
            if (route === "delete") {
              deleteFeaturedTag.run(observed, { id, now: NOW, credential }, (fn) => state.storage.transactionSync(fn));
            } else {
              const key = new Db(state.storage.sql).first<{ k: string }>(
                "SELECT name AS k FROM featured_tags WHERE id = ?",
                id,
              );
              unfeatureTag(new Db(observed), alice.id, key!.k, NOW);
            }
          });
          return seen;
        });
        const [statement] = removal(seen);
        expect(statement?.rows).toHaveLength(1);
        read.push({ route, row: statement!.rows[0]! });
        queries.add(statement!.query);
        expect(await sql(h.store, "SELECT id FROM featured_tags WHERE id = ?", id)).toEqual([]);
      }
    }
    const shape = read.map(({ route, row }) => ({
      route,
      key: row.key === null ? null : (row.key as string).length,
      spelling: row.spelling === null ? null : (row.spelling as ArrayBuffer).byteLength,
    }));
    expect(shape).toEqual([
      { route: "delete", key: null, spelling: 3 },
      { route: "unfeature", key: null, spelling: 3 },
      { route: "delete", key: 6, spelling: null },
      { route: "unfeature", key: 6, spelling: null },
      { route: "delete", key: 8, spelling: REMOVE_SPELLING_UNITS + 1 },
      { route: "unfeature", key: 8, spelling: REMOVE_SPELLING_UNITS + 1 },
    ]);
    for (const { key, spelling } of shape) {
      expect(key ?? 0).toBeLessThanOrEqual(2 * TAG_NAME_BYTES);
      expect(spelling ?? 0).toBeLessThanOrEqual(REMOVE_SPELLING_BYTES);
    }
    // Each name's first read is the Column opcode octet_length takes, with OPFLAG_BYTELENARG (0xC0): its length from the
    // record header, the value not loaded.
    expect(queries.size).toBe(2);
    for (const statement of queries) {
      const program = await sql<{ opcode: string; p1: number; p2: number; p3: number; p4: string | null; p5: number }>(
        h.store,
        `EXPLAIN ${statement}`,
        "x",
        "y",
      );
      const measured = program.flatMap((op, at) =>
        op.opcode === "Function" && op.p4 === "octet_length(1)" ? [at] : [],
      );
      expect(measured).toHaveLength(2);
      for (const at of measured) {
        const column = program[at - 1]!;
        const earlier = program
          .slice(0, at - 1)
          .filter((op) => op.opcode === "Column" && op.p1 === column.p1 && op.p2 === column.p2);
        expect([column.opcode, column.p3, column.p5 & 0xc0, earlier]).toEqual(["Column", program[at]!.p2, 0xc0, []]);
      }
    }
  });

  // C17. Deletion by id seeks the row by its id, unfeature by (account_id, name), and deletion reads the same rows as
  // the owner's imported rows grow under statistics taken before.
  it("seeks the row by its key, with stale statistics", async () => {
    const h = await setup();
    const { alice } = h.users;
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "write:accounts" as const, now: NOW };
    const grow = (from: number, to: number) =>
      sql(
        h.store,
        `WITH RECURSIVE n(i) AS (SELECT CAST(?2 AS INTEGER) UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
				INSERT INTO featured_tags (id, account_id, name, display_name)
				SELECT CAST(810000000000000000 + i AS TEXT), ?1, 'k' || i, 'K' || i FROM n`,
        alice.id,
        from,
        to,
      );
    await grow(1, 10);
    const capture = async () => {
      const id = await imported(h, "'target'", "'Target'");
      const run = await plannedRun(h, /featured_tags f\b/, deleteFeaturedTag, { id, now: NOW, credential }, true);
      expect(run.result).toEqual({ status: "ok", value: true });
      expect(run.plans).toHaveLength(1);
      expect(run.plans[0]!.plan).toContain("SEARCH f USING INDEX sqlite_autoindex_featured_tags_1 (id=?)");
      return run.plans[0]!.rows;
    };
    const { before, after } = await staleStatistics(h, { capture, grow: () => grow(11, 1000) });
    expect(await sql(h.store, "SELECT count(*) AS n FROM featured_tags WHERE account_id = ?", alice.id)).toEqual([
      { n: 1000 },
    ]);
    expect(after).toBe(before);
    const unfeature = await runInDurableObject(h.store, (_instance, state) => {
      const plans: PlannedStatement[] = [];
      unfeatureTag(new Db(plannedSql(state.storage.sql, /featured_tags f\b/, plans)), alice.id, "k500", NOW);
      return plans;
    });
    expect(unfeature.map((statement) => statement.plan)).toEqual([
      expect.arrayContaining(["SEARCH f USING INDEX sqlite_autoindex_featured_tags_2 (account_id=? AND name=?)"]),
    ]);
  });

  // C19 (RES-2, a timing witness): the normalization of the longest spelling a Remove names, at the worst NFKC expansion.
  it("normalizes a spelling of REMOVE_SPELLING_UNITS quickly", () => {
    const started = performance.now();
    expect(normalizeTag("\uFDFA".repeat(REMOVE_SPELLING_UNITS)).length).toBeGreaterThan(REMOVE_SPELLING_UNITS);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

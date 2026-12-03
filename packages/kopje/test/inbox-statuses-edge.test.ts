import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { MAX_REMOTE_FIELDS } from "../src/domain/account-columns";
import { STAGING_READ } from "../src/domain/deliveries";
import { deleteStatusBatch, PURGE_BATCH } from "../src/domain/inbox";
import { MAX_LINKED_REPLIES, MAX_STATUS_MENTION_ROWS } from "../src/domain/remote-statuses";
import { MAX_STATUS_EDITS } from "../src/domain/statuses";
import { verifyQuotes } from "../src/federation/quotes";
import { handleQueue } from "../src/jobs/queue";
import type { StoreStub } from "../src/platform/store-client";
import { sha256Hex } from "../src/security/tokens";
import { seedAccount, sql } from "./api-helpers";
import { countingStore, harness, inboxDeps, NOW, seedInstanceKey } from "./app-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD, runStoreJobs } from "./helpers";
import {
  LOCAL,
  MASTODON,
  mastodonActor,
  MISSKEY_CONTEXT,
  misskeyActor,
  signedInit,
  type TestActor,
} from "./inbox-helpers";
import {
  accountId,
  ALICE,
  ALICE_URI,
  announce,
  AS,
  create,
  DAVE,
  DAVE_URI,
  followed,
  like,
  localStatus,
  mastodonNote,
  misskeyNote,
  nextId,
  type Note,
  notifications,
  OTHER,
  PUBLIC,
  remove,
  type Setup,
  setup,
  statuses,
  statusRow,
  undo,
  update,
  retractionsAtCap,
} from "./inbox-status-helpers";
import { quoting, serveStamp } from "./quote-helpers";
import { seedReceipts } from "./status-helpers";

// Inbound statuses' boundaries and orderings: the Update watermark, retractions at the cap, Undo of a Like
// stored under another id, the deletion job's per-batch budget and its interplay with an actor's purge, the wrapper
// audience of boosts, bounds at their limits, contexts past the JSON bounds, the Store's request rounds, search
// without a valid token, and the canonical WebFinger domain. Test names cite the invariants.

const at = (minutes: number) => new Date(Date.parse("2026-10-11T12:00:00Z") + minutes * 60_000).toISOString();

async function remoteAccounts(t: Setup, count: number, host = "many.example"): Promise<string[]> {
  await sql(
    t.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO accounts (id, uri, username, domain) SELECT printf('4%017d', i), 'https://' || ? || '/u/' || i,
			'u' || i, ? FROM n`,
    count,
    host,
    host,
  );
  return Array.from({ length: count }, (_, i) => `https://${host}/u/${i + 1}`);
}

describe("ID-7: the Update watermark", () => {
  it("ignores an older content Update after a newer metadata-only one", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    await t.post(bob, update(bob, { ...note, sensitive: true }, at(60)));
    await t.post(bob, update(bob, { ...note, content: "<p>older</p>" }, at(30)));
    const row = (await statusRow(t.store, note.id))!;
    expect(row).toMatchObject({ content: note.content, sensitive: 1, edited_at: null });
    expect(await sql(t.store, "SELECT remote_version FROM statuses WHERE id = ?", row.id)).toEqual([
      { remote_version: "2026-10-11T13:00:00.000Z" },
    ]);
    expect(await sql(t.store, "SELECT * FROM status_edits")).toEqual([]);
  });

  it("ignores an Update dated beyond the skew until the clock reaches it, and orders versions as written", async () => {
    const clock = { now: NOW };
    const t = await setup(clock);
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const id = (await statusRow(t.store, note.id))!.id;
    const ahead = new Date(NOW + 10 * 60_000).toISOString();
    const edit = update(bob, { ...note, content: "<p>ahead</p>" }, ahead);
    const version = () => sql(t.store, "SELECT remote_version AS v FROM statuses WHERE id = ?", id);
    // More than five minutes ahead: nothing changes, no history.
    expect(await t.post(bob, edit)).toBe(202);
    expect((await statusRow(t.store, note.id))?.content).toBe(note.content);
    expect(await sql(t.store, "SELECT * FROM status_edits")).toEqual([]);
    expect(await version()).toEqual([{ v: "2026-10-11T12:00:00.000Z" }]);
    // Once the clock is within the skew, it applies, stored as written.
    clock.now = NOW + 6 * 60_000;
    expect(await t.post(bob, edit)).toBe(202);
    expect((await statusRow(t.store, note.id))?.content).toBe("<p>ahead</p>");
    expect(await version()).toEqual([{ v: ahead }]);
    // An older version, and the same one replayed as the clock moves on, change nothing.
    clock.now = NOW + 7 * 60_000;
    await t.post(bob, update(bob, { ...note, content: "<p>older</p>" }, new Date(NOW + 9 * 60_000).toISOString()));
    clock.now = NOW + 60 * 60_000;
    await t.post(bob, { ...edit, object: { ...edit.object, content: "<p>replayed</p>" } });
    expect((await statusRow(t.store, note.id))?.content).toBe("<p>ahead</p>");
    expect(await sql(t.store, "SELECT count(*) AS n FROM status_edits")).toEqual([{ n: 2 }]);
    expect(await version()).toEqual([{ v: ahead }]);
  });

  it("leaves nothing for every order of Create, Update and Delete", async () => {
    const orders = ["CUD", "CDU", "UCD", "UDC", "DCU", "DUC"];
    for (const order of orders) {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      await followed(t, bob);
      const note = mastodonNote(bob);
      const activities = {
        C: create(bob, note),
        U: update(bob, { ...note, content: "<p>edited</p>" }, at(60)),
        D: remove(bob, note.id),
      };
      for (const step of order) {
        expect(await t.post(bob, activities[step as "C" | "U" | "D"]), `${order} ${step}`).toBe(202);
      }
      // Settle a deletion job the order may have left.
      const deps = inboxDeps(() => t.store, t.web.loader);
      await t.queue.deliver((batch) => handleQueue(batch, { ...t.env, MAINTENANCE: "off" } as Env, deps));
      expect(await statuses(t.store), order).toEqual([]);
      expect(await sql(t.store, "SELECT * FROM status_edits"), order).toEqual([]);
      expect(
        await sql(t.store, "SELECT target_uri FROM inbound_retractions WHERE actor_uri = ?", bob.uri),
        order,
      ).toEqual([{ target_uri: note.id }]);
    }
  });
});

describe("ID-7: an Update that names no version, of an edited status", () => {
  const choices = (cats: number) => [
    { type: "Note", name: "cats", replies: { type: "Collection", totalItems: cats } },
    { type: "Note", name: "dogs", replies: { type: "Collection", totalItems: 0 } },
  ];

  // bob's poll quoting carol's status with an accepted stamp, tagging alice; dave follows bob. With `edited`, bob's
  // significant edit (version at(60)) is applied, which sets edited_at. Then dave boosts it.
  async function world(edited: boolean) {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob, DAVE);
    const carol = await mastodonActor(t.web, "carol", { origin: OTHER, key: 2 });
    const target = mastodonNote(carol);
    t.web.serve(target.id, { "@context": AS, ...target });
    const stamp = () => `${carol.uri}/quote_authorizations/${nextId()}`;
    const first = stamp();
    const note = quoting(bob, target.id, first, {
      type: "Question",
      endTime: "2026-10-13T00:00:00Z",
      votersCount: 0,
      oneOf: choices(0),
      cc: [`${bob.uri}/followers`, ALICE_URI],
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
    });
    serveStamp(t.web, first, carol, note.id, target.id);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const deps = { ...inboxDeps(() => t.store, t.web.loader), now: () => NOW };
    for (let round = 0; await verifyQuotes(t.env, deps); round++) {
      expect(round).toBeLessThan(20);
    }
    const id = (await statusRow(t.store, note.id))!.id;
    if (edited) {
      expect(await t.post(bob, update(bob, { ...note, content: "<p>edited</p>" }, at(60)))).toBe(202);
      expect(await statusRow(t.store, note.id)).toMatchObject({ content: "<p>edited</p>", edited_at: at(60) });
    }
    const boosted = await t.request(`/api/v1/statuses/${id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.dave}` },
    });
    expect(boosted.status).toBe(200);
    const state = () =>
      sql(
        t.store,
        `SELECT s.content, s.edited_at, s.quote_policy, p.votes_count, q.state, q.approval_uri,
				(SELECT json_group_array(CAST(id AS TEXT) || ' ' || type) FROM notifications) AS notifications
			FROM statuses s JOIN polls p ON p.status_id = s.id JOIN quotes q ON q.status_id = s.id WHERE s.id = ?`,
        id,
      );
    expect(await state()).toMatchObject([{ votes_count: 0, state: "accepted", approval_uri: first }]);
    return { t, bob, note, stamp, state };
  }

  // bob's Update of `note` with new counts, a quote policy and a new stamp, naming no `updated`: a delivered poll
  // Update of a status never edited, or a peer's cached copy of `note` from before its edit.
  const unversioned = (bob: TestActor, note: Note, stamp: string) => {
    const activity = update(bob, note, at(0));
    return {
      ...activity,
      id: `${note.id}#updates/unversioned`,
      object: {
        ...note,
        votersCount: 1,
        oneOf: choices(1),
        quoteAuthorization: stamp,
        interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } },
      },
    };
  };

  it("changes nothing of an edited status: counts, policy, stamp, notifications", async () => {
    const { t, bob, note, stamp, state } = await world(true);
    const before = await state();
    expect(await t.post(bob, unversioned(bob, note, stamp()))).toBe(202);
    expect(await state()).toEqual(before);
  });

  // The branch ran: the same Update of a status never edited is the implicit update.
  it("refreshes a status never edited: the counts, the policy and the stamp, which notifies the booster", async () => {
    const { t, bob, note, stamp, state } = await world(false);
    const before = (await state())[0]!;
    expect(await t.post(bob, unversioned(bob, note, stamp()))).toBe(202);
    const after = (await state())[0]!;
    expect(after).toMatchObject({ content: note.content, edited_at: null, votes_count: 1, state: "pending" });
    expect(after.quote_policy).not.toBe(before.quote_policy);
    expect(await sql(t.store, "SELECT account_id FROM notifications WHERE type = 'update'")).toEqual([
      { account_id: DAVE },
    ]);
  });

  it("refreshes an edited status's counts from an Update naming its stored version", async () => {
    const { t, bob, note, state } = await world(true);
    const same = update(bob, { ...note, content: "<p>edited</p>", votersCount: 2, oneOf: choices(2) }, at(60));
    expect(await t.post(bob, { ...same, id: `${note.id}#updates/counts` })).toBe(202);
    expect(await state()).toMatchObject([{ content: "<p>edited</p>", edited_at: at(60), votes_count: 2 }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM status_edits")).toEqual([{ n: 2 }]);
  });
});

describe("ID-7: versions of a status first seen late", () => {
  it("stores nothing for a far-future Update of an unknown uri", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, { published: new Date(NOW - 60_000).toISOString() });
    expect(await t.post(bob, update(bob, note, new Date(NOW + 60 * 60_000).toISOString()))).toBe(202);
    expect(await statuses(t.store)).toEqual([]);
    expect(await notifications(t.store)).toEqual([]);
  });

  it("rejects an Update older than the already-edited version it was first stored at", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, { updated: at(60), content: "<p>edited before we saw it</p>" });
    await t.post(bob, create(bob, note));
    await t.post(bob, update(bob, { ...note, content: "<p>older</p>" }, at(30)));
    expect(await statusRow(t.store, note.id)).toMatchObject({
      content: "<p>edited before we saw it</p>",
      edited_at: at(60),
    });
    expect(await sql(t.store, "SELECT * FROM status_edits")).toEqual([]);
  });
});

describe("RES-2: remote times outside the stored form", () => {
  it("stores a Note, its edit and a boost dated before year 0 at their arrival", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const arrival = new Date(NOW).toISOString();
    const note = mastodonNote(bob, { published: "-000001-06-01T00:00:00Z" });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({ published_at: arrival, edited_at: null });
    // A newer version that is still before year 0: the edit applies, at its arrival.
    const edit = update(bob, { ...note, content: "<p>edited</p>" }, "-000001-07-01T00:00:00Z");
    expect(await t.post(bob, edit)).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({ content: "<p>edited</p>", edited_at: arrival });
    const local = await localStatus(t, { status: "boost target", visibility: "public" });
    const boost = announce(bob, local.uri, { published: "-000001-06-01T00:00:00Z" });
    expect(await t.post(bob, boost)).toBe(202);
    expect(await sql(t.store, "SELECT published_at FROM statuses WHERE uri = ?", boost.id)).toEqual([
      { published_at: arrival },
    ]);
  });

  // ID-7: the Update watermark reads the stored versions as stored, not the times a read presents (which fall back on
  // the arrival): a stored time before year 0 is older than any version, as it always was.
  it("applies an Update over a stored time outside the form, which presents as its later arrival", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    await sql(
      t.store,
      `UPDATE statuses SET published_at = '-000001-06-01T00:00:00.000Z', edited_at = NULL, remote_version = NULL,
				created_at = '2026-10-21T00:00:00.000Z' WHERE uri = ?`,
      note.id,
    );
    expect(await t.post(bob, update(bob, { ...note, content: "<p>edited</p>" }, "2025-10-01T00:00:00.000Z"))).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({
      content: "<p>edited</p>",
      edited_at: "2025-10-01T00:00:00.000Z",
    });
  });
});

describe("ID-7: retractions at the per-actor cap", () => {
  it("answers 503 to a Delete or Undo it cannot record, and changes nothing", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const local = await localStatus(t, { status: "liked", visibility: "public" });
    const liked = like(bob, local.uri);
    await t.post(bob, liked);
    await retractionsAtCap(t, bob);

    expect(await t.post(bob, remove(bob, note.id))).toBe(503);
    expect((await statuses(t.store)).map((s) => s.uri)).toContain(note.id);
    expect(await t.post(bob, undo(bob, { id: liked.id, type: "Like", actor: bob.uri, object: local.uri }))).toBe(503);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: liked.id }]);
    // A stored boost's Delete and an Announce's Undo at the cap: 503, the boost stays.
    // (Storing a boost records no retraction, so it is taken at the cap.)
    const boost = announce(bob, local.uri);
    expect(await t.post(bob, boost)).toBe(202);
    expect(await t.post(bob, remove(bob, boost.id))).toBe(503);
    expect(await t.post(bob, undo(bob, { id: boost.id, type: "Announce", actor: bob.uri, object: local.uri }))).toBe(
      503,
    );
    expect((await statuses(t.store)).map((s) => s.uri)).toContain(boost.id);
    // A Delete of an unknown object at the cap is answered 202 and not recorded (as documented).
    expect(await t.post(bob, remove(bob, `${bob.uri}/statuses/unknown`))).toBe(202);
    expect(
      await sql(t.store, "SELECT * FROM inbound_retractions WHERE target_uri = ?", `${bob.uri}/statuses/unknown`),
    ).toEqual([]);
  });
});

describe("ID-7: an Undo of one of two outstanding Likes of a status", () => {
  it("removes only its own id, so the favourite stays, and a replay of the undone Like does not come back", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "liked twice", visibility: "public" });
    const first = like(bob, local.uri);
    const second = like(bob, local.uri);
    await t.post(bob, first);
    await t.post(bob, second);
    await t.post(bob, undo(bob, { id: second.id, type: "Like", actor: bob.uri, object: local.uri }));
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: first.id }]);
    expect(await sql(t.store, "SELECT target_uri FROM inbound_retractions")).toEqual([{ target_uri: second.id }]);
    await t.post(bob, second);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: first.id }]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(1);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "favourite" }]);
  });
});

describe("RES-6: the deletion job", () => {
  it("writes at most PURGE_BATCH rows per batch, hiding included", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    await remoteAccounts(t, PURGE_BATCH + 100);
    await sql(
      t.store,
      `INSERT INTO status_mentions (status_id, account_id, silent)
			SELECT ?, id, 1 FROM accounts WHERE domain = 'many.example' ORDER BY id LIMIT ?`,
      row.id,
      MAX_STATUS_MENTION_ROWS,
    );
    await sql(
      t.store,
      `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
			SELECT printf('5%017d', CAST(substr(id, 2) AS INTEGER)), uri || '/boost', id, ?, 'public', '2026-10-11T13:00:00.000Z'
			FROM accounts WHERE domain = 'many.example'`,
      row.id,
    );
    await sql(
      t.store,
      "INSERT INTO inbound_jobs (kind, key, actor_uri, created_at) VALUES ('delete', ?, ?, ?)",
      row.id,
      bob.uri,
      NOW,
    );
    const written: number[] = [];
    for (let batch = 0; batch < 10; batch++) {
      const result = await runInDurableObject(t.store, (_instance, state) => {
        const db = new Db(state.storage.sql);
        const before = db.first<{ n: number }>("SELECT total_changes() AS n")!.n;
        const pending = deleteStatusBatch(db, row.id, NOW);
        return { pending, changes: db.first<{ n: number }>("SELECT total_changes() AS n")!.n - before };
      });
      written.push(result.changes);
      if (batch === 0) {
        // Hidden by the first batch: no content, no audience.
        expect(await statusRow(t.store, note.id)).toMatchObject({ visibility: "direct", content: "" });
        expect(await sql(t.store, "SELECT count(*) AS n FROM status_mentions WHERE status_id = ?", row.id)).toEqual([
          { n: 0 },
        ]);
      }
      if (!result.pending) {
        break;
      }
    }
    expect(written.length).toBeGreaterThan(1);
    expect(Math.max(...written)).toBeLessThanOrEqual(PURGE_BATCH);
    expect(await statuses(t.store)).toEqual([]);
  });

  it("withdraws a local boost once when a status Delete and its author’s purge both reach it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    const boosted = await t.request(`/api/v1/statuses/${row.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(boosted.status).toBe(200);
    const boost = (
      await sql<{ id: string; uri: string }>(t.store, "SELECT id, uri FROM statuses WHERE reblog_of_id = ?", row.id)
    )[0]!;
    // More receipts than one batch can stage, so the withdrawal spans batches.
    await seedReceipts(t.store, boost.id, ALICE, 4 * STAGING_READ, NOW);
    const intents = () =>
      sql<{ n: number }>(
        t.store,
        "SELECT count(*) AS n FROM outbound_activities WHERE object_uri = ? AND retracts = 1",
        boost.uri,
      );
    expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    expect(await intents()).toEqual([{ n: 1 }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM statuses WHERE id = ?", boost.id)).toEqual([{ n: 1 }]);

    // The author deletes itself while the Undo is still staging.
    t.web.fail(bob.uri, 410);
    const deletion = { "@context": AS, id: `${bob.uri}#delete`, type: "Delete", actor: bob.uri, object: bob.uri };
    expect(await t.post(bob, deletion)).toBe(202);
    expect(await intents()).toEqual([{ n: 1 }]);
    expect(
      await sql(
        t.store,
        "SELECT count(*) AS n FROM outbound_activities WHERE object_uri = ? AND retracts = 1 AND superseded = 1",
        boost.uri,
      ),
    ).toEqual([{ n: 0 }]);

    // The receipts go a batch at a time once the Undo is staged (as cron or the Queue would run the jobs).
    for (let round = 0; round < 100; round++) {
      if (!(await runStoreJobs(t.store, BUILD, { now: NOW })).pending) {
        break;
      }
    }
    expect(await statuses(t.store)).toEqual([]);
    expect(await intents()).toEqual([{ n: 1 }]);
  });
});

describe("VIS-6: the audience of a boost", () => {
  it("notifies a local author of a private boost only if they may see the boost", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob, DAVE);
    await followed(t, carol, DAVE);
    const local = await localStatus(t, { status: "public post", visibility: "public" });
    // bob boosts it for his followers (dave): alice neither follows bob nor is addressed.
    await t.post(bob, announce(bob, local.uri, { to: [`${bob.uri}/followers`], cc: [] }));
    // carol boosts it for her followers and addresses alice.
    await t.post(carol, announce(carol, local.uri, { to: [`${carol.uri}/followers`], cc: [ALICE_URI] }));
    const carolId = (await accountId(t.store, carol.uri))!;
    expect(await sql(t.store, "SELECT account_id, type, from_account_id FROM notifications")).toEqual([
      { account_id: ALICE, type: "reblog", from_account_id: carolId },
    ]);
    expect((await statuses(t.store)).filter((s) => s.reblog_of_id !== null).map((s) => s.visibility)).toEqual([
      "private",
      "private",
    ]);
    const listed = await t.api<{ type: string; account: { id: string } }[]>("/api/v1/notifications");
    expect(listed.body.map((n) => n.account.id)).toEqual([carolId]);
    // alice follows bob now: his boost is visible to her, but no notification was written for it.
    const bobId = (await accountId(t.store, bob.uri))!;
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      ALICE,
      bobId,
    );
    expect((await t.api<unknown[]>("/api/v1/notifications")).body).toHaveLength(1);
  });
});

describe("VIS-2: edits never add recipients to a direct or limited status", () => {
  it("keeps a direct status and a Misskey specified note to their recipients", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const direct = mastodonNote(bob, { to: [ALICE_URI], cc: [], tag: [{ type: "Mention", href: ALICE_URI }] });
    await t.post(bob, create(bob, direct));
    const widened = (note: Note) => ({
      ...note,
      to: [...note.to, DAVE_URI, PUBLIC],
      tag: [
        { type: "Mention", href: ALICE_URI },
        { type: "Mention", href: DAVE_URI },
      ],
      content: "<p>now @dave too</p>",
    });
    await t.post(bob, update(bob, widened(direct), at(60)));
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    const specified = misskeyNote(neko, { to: [ALICE_URI], cc: [] });
    await t.post(neko, create(neko, specified, MISSKEY_CONTEXT));
    await t.post(neko, { ...update(neko, widened(specified), at(60)), "@context": MISSKEY_CONTEXT });
    for (const [uri, visibility] of [
      [direct.id, "direct"],
      [specified.id, "limited"],
    ] as const) {
      const row = (await statusRow(t.store, uri))!;
      expect(row.visibility).toBe(visibility);
      expect(row.content).toBe("<p>now @dave too</p>");
      expect(await sql(t.store, "SELECT account_id FROM status_mentions WHERE status_id = ?", row.id)).toEqual([
        { account_id: ALICE },
      ]);
      expect((await t.api(`/api/v1/statuses/${row.id}`, "dave")).status).toBe(404);
    }
    expect((await notifications(t.store)).filter((n) => n.account_id === DAVE)).toEqual([]);
  });

  it("notifies a local account newly mentioned by an edit of a public status, addressed or not, as an ordinary mention", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    await t.post(
      bob,
      update(
        bob,
        {
          ...note,
          content: "<p>now @alice and @dave</p>",
          cc: [...note.cc, ALICE_URI],
          tag: [
            { type: "Mention", href: ALICE_URI },
            { type: "Mention", href: DAVE_URI },
          ],
        },
        at(60),
      ),
    );
    // A significant edit (its text names them) broadcasts: alice is addressed and mentioned; dave, only tagged and not
    // following bob, is notified all the same, never limited (ProcessStatusUpdateService#update_mentions! and
    // broadcast_updates!).
    expect(await sql(t.store, "SELECT account_id, type, filtered FROM notifications ORDER BY account_id")).toEqual([
      { account_id: ALICE, type: "mention", filtered: 0 },
      { account_id: DAVE, type: "mention", filtered: 0 },
    ]);
  });
});

describe("RES-4: bounds at their limits", () => {
  it(`keeps ${MAX_STATUS_EDITS} versions of history: the 101st replaces the newest`, async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const id = (await statusRow(t.store, note.id))!.id;
    // One edit through the inbox (the original and v1), then history seeded up to one short of the cap.
    await t.post(bob, update(bob, { ...note, content: "<p>v1</p>" }, at(1)));
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO status_edits (status_id, content, created_at) SELECT ?, '<p>v' || i || '</p>', ? FROM n`,
      MAX_STATUS_EDITS - 2,
      id,
      at(2),
    );
    await sql(t.store, "UPDATE statuses SET remote_version = ? WHERE id = ?", at(MAX_STATUS_EDITS - 2), id);
    const count = () => sql(t.store, "SELECT count(*) AS n FROM status_edits WHERE status_id = ?", id);
    expect(await count()).toEqual([{ n: MAX_STATUS_EDITS - 1 }]);
    // The 100th version is kept like any other.
    await t.post(bob, update(bob, { ...note, content: `<p>v${MAX_STATUS_EDITS - 1}</p>` }, at(MAX_STATUS_EDITS - 1)));
    expect(await count()).toEqual([{ n: MAX_STATUS_EDITS }]);
    // The 101st replaces the newest.
    await t.post(bob, update(bob, { ...note, content: "<p>latest</p>" }, at(MAX_STATUS_EDITS)));
    const history = await sql<{ content: string }>(
      t.store,
      "SELECT content FROM status_edits WHERE status_id = ? ORDER BY id",
      id,
    );
    expect(history).toHaveLength(MAX_STATUS_EDITS);
    expect(history[0]?.content).toBe(note.content);
    expect(history.at(-2)?.content).toBe(`<p>v${MAX_STATUS_EDITS - 2}</p>`);
    expect((await statusRow(t.store, note.id))?.content).toBe("<p>latest</p>");
    expect(history.at(-1)?.content).toBe("<p>latest</p>");
  });

  it(`stores at most ${MAX_STATUS_MENTION_ROWS} recipients, local first, and keeps the bound on redelivery`, async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const many = await remoteAccounts(t, MAX_STATUS_MENTION_ROWS + 50);
    const note = mastodonNote(bob, { to: [PUBLIC], cc: [...many, ALICE_URI] });
    await t.post(bob, create(bob, note));
    const id = (await statusRow(t.store, note.id))!.id;
    const count = () => sql(t.store, "SELECT count(*) AS n FROM status_mentions WHERE status_id = ?", id);
    expect(await count()).toEqual([{ n: MAX_STATUS_MENTION_ROWS }]);
    expect(
      await sql(t.store, "SELECT 1 AS x FROM status_mentions WHERE status_id = ? AND account_id = ?", id, ALICE),
    ).toHaveLength(1);
    expect(await t.post(bob, create(bob, note), { path: "/ap/users/dave/inbox" })).toBe(202);
    expect(await count()).toEqual([{ n: MAX_STATUS_MENTION_ROWS }]);
    expect(
      await sql(t.store, "SELECT silent FROM status_mentions WHERE status_id = ? AND account_id = ?", id, DAVE),
    ).toEqual([{ silent: 1 }]);
  });

  it(`links at most ${MAX_LINKED_REPLIES} earlier replies to an arriving parent`, async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const parent = mastodonNote(bob);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO statuses (id, uri, account_id, in_reply_to_uri, visibility, published_at)
			SELECT printf('6%017d', i), ? || '/replies/' || i, ?, ?, 'public', '2026-10-11T13:00:00.000Z' FROM n`,
      MAX_LINKED_REPLIES + 50,
      bob.uri,
      bobId,
      parent.id,
    );
    await t.post(bob, create(bob, parent));
    expect(await sql(t.store, "SELECT count(*) AS n FROM statuses WHERE in_reply_to_id IS NOT NULL")).toEqual([
      { n: MAX_LINKED_REPLIES },
    ]);
    expect((await statusRow(t.store, parent.id))?.replies_count).toBe(MAX_LINKED_REPLIES);
  });

  it(`shows at most ${MAX_REMOTE_FIELDS} profile fields`, async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob", {
      extra: {
        attachment: Array.from({ length: MAX_REMOTE_FIELDS + 4 }, (_, i) => ({
          type: "PropertyValue",
          name: `f${i}`,
          value: `v${i}`,
        })),
      },
    });
    const bobId = await followed(t, bob);
    const shown = await t.api<{ fields: { name: string }[] }>(`/api/v1/accounts/${bobId}`);
    expect(shown.body.fields.map((f) => f.name)).toEqual(Array.from({ length: MAX_REMOTE_FIELDS }, (_, i) => `f${i}`));
  });
});

describe("RES-2: JSON-LD contexts past the JSON bounds", () => {
  const big = {
    "@context": Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`t${i}`, `https://ex.example/${i}`])),
  };

  // An actor's document is read by its projection, which loads no context it names (remote-actor.ts actorProjection):
  // neither a cached one past the bounds nor a fresh one is read, and nothing is cached. The context loader's own
  // refusal of both is test/loader-json.test.ts's.
  it("reads an actor naming contexts past the bounds without loading them", async () => {
    const t = await setup();
    const cachedUrl = "https://ctx.example/cached";
    await sql(
      t.store,
      "INSERT INTO fedify_kv (key, value, expires_at) VALUES (?, ?, NULL)",
      JSON.stringify(["_fedify", "remoteDocument", cachedUrl]),
      JSON.stringify({ contextUrl: null, document: big, documentUrl: cachedUrl }),
    );
    const fresh = "https://ctx.example/fresh";
    t.web.serve(fresh, big, "application/ld+json");
    const bob = await mastodonActor(t.web, "bob");
    bob.document["@context"] = [AS, "https://w3id.org/security/v1", cachedUrl, fresh];
    t.web.serve(bob.uri, bob.document);
    expect(await t.post(bob, like(bob, `${LOCAL}/ap/o/x`))).toBe(202);
    expect(t.web.fetched).toContain(bob.uri);
    expect(t.web.fetched).not.toContain(fresh);
    expect(await sql(t.store, "SELECT uri FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ uri: bob.uri }]);
    expect(
      await sql(
        t.store,
        "SELECT key FROM fedify_kv WHERE key = ?",
        JSON.stringify(["_fedify", "remoteDocument", fresh]),
      ),
    ).toEqual([]);
  });
});

describe("the Store asks for documents at most three times per activity", () => {
  it("answers 202 after the third round without a fourth", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    let calls = 0;
    const store = t.store as unknown as Record<string | symbol, (...args: unknown[]) => unknown>;
    const wrapped = new Proxy(store, {
      get: (target, prop) =>
        prop === "receiveActivity"
          ? () => {
              calls++;
              return Promise.resolve({
                applied: false,
                reason: "need-object",
                jobsPending: false,
                need: { kind: "status", uri: `${OTHER}/objects/${calls}` },
              });
            }
          : (...args: unknown[]) => target[prop]!(...args),
    }) as unknown as StoreStub;
    const h = harness(wrapped, {}, undefined, { keygen: fixtureKeyGen, loader: t.web.loader });
    const response = await h.request("/inbox", await signedInit(bob, "/inbox", announce(bob, `${OTHER}/objects/0`)));
    expect(response.status).toBe(202);
    expect(calls).toBe(3);
    expect(t.web.fetched.filter((url) => url.startsWith(`${OTHER}/objects/`))).toEqual([
      `${OTHER}/objects/1`,
      `${OTHER}/objects/2`,
      `${OTHER}/objects/3`,
    ]);
  });
});

describe("NET-4: search resolution fetches nothing without a valid token", () => {
  it("answers an invalid, revoked, expired, suspended, wrong-scope or app token from the gate alone", async () => {
    const t = await setup();
    await seedInstanceKey(t.store);
    const revoked = t.tokens.dave;
    await sql(t.store, "DELETE FROM oauth_tokens WHERE account_id = ?", DAVE);
    const expired = "token-expired";
    await sql(
      t.store,
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, expires_at) VALUES (?, 'access', 'test', ?, 'read', ?)",
      await sha256Hex(expired),
      ALICE,
      new Date(NOW - 1000).toISOString(),
    );
    const suspended = "token-suspended";
    const carol = await seedAccount(t.store, { username: "carol" });
    await sql(
      t.store,
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'test', ?, 'read')",
      await sha256Hex(suspended),
      carol,
    );
    await sql(
      t.store,
      "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
      new Date(NOW).toISOString(),
      carol,
    );
    const writeOnly = "token-write-only";
    await sql(
      t.store,
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'test', ?, 'write')",
      await sha256Hex(writeOnly),
      ALICE,
    );
    const appOnly = "token-app-only";
    await sql(
      t.store,
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes) VALUES (?, 'access', 'test', NULL, 'read')",
      await sha256Hex(appOnly),
    );
    const searches = [
      `/api/v2/search?resolve=true&q=${encodeURIComponent(`${MASTODON}/users/bob`)}`,
      `/api/v1/accounts/search?resolve=true&q=${encodeURIComponent("bob@mastodon.example")}`,
    ];
    const dns: string[] = [];
    const loader = {
      fetch: t.web.fetch,
      checkHost: (url: URL) => {
        dns.push(url.hostname);
        return Promise.resolve();
      },
    };
    for (const path of searches) {
      const answers = [];
      for (const value of ["not-a-token", revoked, expired, suspended, writeOnly, appOnly]) {
        const { stub, calls, records } = countingStore(t.store);
        const h = harness(stub, {}, BUILD, { keygen: fixtureKeyGen, loader });
        const response = await h.request(path, { headers: { authorization: `Bearer ${value}` } });
        // After the host check's domain read (WEB-6), the resolution gate ran, answered the failure and prepared
        // nothing; no signer read, no other call.
        expect([path, calls]).toEqual([path, ["instanceDomain", "resolutionGate"]]);
        answers.push([response.status, records[1]!.answer]);
      }
      expect([path, answers]).toEqual([
        path,
        [
          [401, { status: "unauthenticated" }],
          [401, { status: "unauthenticated" }],
          [401, { status: "unauthenticated" }],
          [403, { status: "suspended" }],
          [403, { status: "insufficient_scope" }],
          [422, { status: "user_required" }],
        ],
      ]);
    }
    expect([t.web.fetched, dns]).toEqual([[], []]);
  });
});

describe("ID-7: a retryable refusal commits nothing", () => {
  it("rolls back the actor and keys refreshed by a Delete that answers 503", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    await retractionsAtCap(t, bob);
    // The stored key is stale, so the Delete fetches the actor anew, whose document has changed.
    await sql(t.store, "UPDATE remote_keys SET fetched_at = 0");
    const accountsBefore = await sql(t.store, "SELECT * FROM accounts WHERE uri = ?", bob.uri);
    const keysBefore = await sql(t.store, "SELECT * FROM remote_keys");
    bob.document.name = "renamed";
    t.web.serve(bob.uri, bob.document);
    t.web.fetched.length = 0;
    expect(await t.post(bob, remove(bob, note.id))).toBe(503);
    expect(t.web.fetched).toContain(bob.uri);
    expect(await sql(t.store, "SELECT * FROM accounts WHERE uri = ?", bob.uri)).toEqual(accountsBefore);
    expect(await sql(t.store, "SELECT * FROM remote_keys")).toEqual(keysBefore);
    expect((await statuses(t.store)).map((s) => s.uri)).toContain(note.id);
  });

  it("needs room for the Undo’s own id only: with one free slot, it applies", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "liked twice", visibility: "public" });
    const first = like(bob, local.uri);
    const second = like(bob, local.uri);
    await t.post(bob, first);
    await t.post(bob, second);
    await retractionsAtCap(t, bob);
    expect(await t.post(bob, undo(bob, { id: second.id, type: "Like", actor: bob.uri, object: local.uri }))).toBe(503);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes ORDER BY id")).toEqual([
      { uri: first.id },
      { uri: second.id },
    ]);
    await sql(
      t.store,
      "DELETE FROM inbound_retractions WHERE actor_uri = ? AND target_uri LIKE ?",
      bob.uri,
      "%/filler/1",
    );
    expect(await t.post(bob, undo(bob, { id: second.id, type: "Like", actor: bob.uri, object: local.uri }))).toBe(202);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: first.id }]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(1);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "favourite" }]);
  });
});

describe("ID-6, ID-7: a deleted status is not created again by anyone", () => {
  it("refuses a Create or Update of a deleted uri by another actor of the origin; an unknown Delete stays the actor’s", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob);
    await followed(t, carol);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    await t.post(bob, remove(bob, note.id));
    expect(await statuses(t.store)).toEqual([]);
    const taken = { ...note, attributedTo: carol.uri };
    await t.post(carol, { ...create(carol, taken), id: `${carol.uri}#create-taken` });
    await t.post(carol, update(carol, { ...taken, content: "<p>mine now</p>" }, at(60)));
    expect(await statuses(t.store)).toEqual([]);
    // Nor as the id of a boost: carol's Announce under the deleted uri stores nothing.
    const local = await localStatus(t, { status: "boost target", visibility: "public" });
    const before = await notifications(t.store);
    await t.post(carol, { ...announce(carol, local.uri), id: note.id });
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);
    expect((await statusRow(t.store, local.uri))?.reblogs_count).toBe(0);
    expect(await notifications(t.store)).toEqual(before);
    // bob's Delete of an object never seen here does not keep carol's from appearing.
    const unseen = mastodonNote(carol);
    await t.post(bob, remove(bob, unseen.id));
    await t.post(carol, create(carol, unseen));
    expect((await statuses(t.store)).map((s) => s.uri)).toContain(unseen.id);
  });
});

describe("RES-4: a public edit at the mention cap", () => {
  it("admits a newly mentioned, addressed local account in place of a remote recipient", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const many = await remoteAccounts(t, MAX_STATUS_MENTION_ROWS);
    const note = mastodonNote(bob, { cc: many });
    await t.post(bob, create(bob, note));
    const id = (await statusRow(t.store, note.id))!.id;
    const count = () => sql(t.store, "SELECT count(*) AS n FROM status_mentions WHERE status_id = ?", id);
    expect(await count()).toEqual([{ n: MAX_STATUS_MENTION_ROWS }]);
    await t.post(
      bob,
      update(
        bob,
        {
          ...note,
          content: "<p>now @alice</p>",
          cc: [...many, ALICE_URI],
          tag: [{ type: "Mention", href: ALICE_URI }],
        },
        at(60),
      ),
    );
    expect(await count()).toEqual([{ n: MAX_STATUS_MENTION_ROWS }]);
    expect(
      await sql(t.store, "SELECT silent FROM status_mentions WHERE status_id = ? AND account_id = ?", id, ALICE),
    ).toEqual([{ silent: 0 }]);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "mention" }]);
  });
});

describe("ID-7: a local boost is withdrawn once, after its deliveries are done", () => {
  it("records no second Undo when the purge reaches a boost whose Undo intent has settled", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    await t.request(`/api/v1/statuses/${row.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    const boost = (
      await sql<{ id: string; uri: string }>(t.store, "SELECT id, uri FROM statuses WHERE reblog_of_id = ?", row.id)
    )[0]!;
    await seedReceipts(t.store, boost.id, ALICE, 4 * STAGING_READ, NOW);
    const undos = () =>
      sql(t.store, "SELECT count(*) AS n FROM outbound_activities WHERE object_uri = ? AND retracts = 1", boost.uri);
    expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    // Batches of the job finish staging the Undo; the boost stays while its receipts go.
    const staged = () =>
      sql(t.store, "SELECT staged FROM outbound_activities WHERE object_uri = ? AND retracts = 1", boost.uri);
    for (let batch = 0; batch < 20 && (await staged())[0]?.staged !== null; batch++) {
      await runInDurableObject(t.store, (_instance, state) =>
        deleteStatusBatch(new Db(state.storage.sql), row.id, NOW),
      );
    }
    expect(await staged()).toEqual([{ staged: null }]);
    expect(await sql(t.store, "SELECT withdrawn FROM statuses WHERE id = ?", boost.id)).toEqual([{ withdrawn: 1 }]);
    // Its deliveries settle and the intent goes, as dropSettledActivity removes it.
    await sql(t.store, "DELETE FROM outbound_activities WHERE object_uri = ? AND retracts = 1", boost.uri);
    t.web.fail(bob.uri, 410);
    const deletion = { "@context": AS, id: `${bob.uri}#delete`, type: "Delete", actor: bob.uri, object: bob.uri };
    expect(await t.post(bob, deletion)).toBe(202);
    for (let round = 0; round < 100; round++) {
      if (!(await runStoreJobs(t.store, BUILD, { now: NOW })).pending) {
        break;
      }
    }
    expect(await statuses(t.store)).toEqual([]);
    expect(await undos()).toEqual([{ n: 0 }]);
  });
});

describe("VIS-6: a reblog notification follows the boost’s audience when read", () => {
  it("hides an already written notification once its recipient may no longer see the boost", async () => {
    const t = await setup();
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, carol, DAVE);
    const local = await localStatus(t, { status: "public post", visibility: "public" });
    const boost = announce(carol, local.uri, { to: [`${carol.uri}/followers`], cc: [ALICE_URI] });
    await t.post(carol, boost);
    const listed = await t.api<{ id: string }[]>("/api/v1/notifications");
    expect(listed.body).toHaveLength(1);
    const id = listed.body[0]!.id;
    expect((await t.api(`/api/v1/notifications/${id}`)).status).toBe(200);
    // alice is no longer addressed by the boost.
    await sql(
      t.store,
      "DELETE FROM status_mentions WHERE account_id = ? AND status_id = (SELECT id FROM statuses WHERE uri = ?)",
      ALICE,
      boost.id,
    );
    expect((await t.api<unknown[]>("/api/v1/notifications")).body).toEqual([]);
    expect((await t.api(`/api/v1/notifications/${id}`)).status).toBe(404);
  });
});

describe("ID-7: no boost of an author whose deletion has started", () => {
  it("refuses a boost of a stored original, and stores no removed one again, while the author is purged", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob);
    await followed(t, carol);
    const bobId = (await accountId(t.store, bob.uri))!;
    // More statuses than one purge batch removes.
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT printf('3%017d', i), ? || '/statuses/' || i, ?, 'public', '2026-10-11T12:00:00.000Z' FROM n`,
      PURGE_BATCH * 2 + 1,
      bob.uri,
      bobId,
    );
    t.web.fail(bob.uri, 410);
    expect(
      await t.post(bob, { "@context": AS, id: `${bob.uri}#delete`, type: "Delete", actor: bob.uri, object: bob.uri }),
    ).toBe(202);
    const kept = `${bob.uri}/statuses/${PURGE_BATCH * 2 + 1}`;
    const removed = `${bob.uri}/statuses/1`;
    expect(await sql(t.store, "SELECT uri FROM statuses WHERE uri IN (?, ?)", kept, removed)).toEqual([{ uri: kept }]);

    // carol boosts the original still stored, then the one the first batch removed, which bob's server still serves.
    expect(await t.post(carol, announce(carol, kept))).toBe(202);
    t.web.serve(removed, mastodonNote(bob, { id: removed, atomUri: removed }));
    expect(await t.post(carol, announce(carol, removed))).toBe(202);
    expect(await sql(t.store, "SELECT uri FROM statuses WHERE reblog_of_id IS NOT NULL OR uri = ?", removed)).toEqual(
      [],
    );
  });
});

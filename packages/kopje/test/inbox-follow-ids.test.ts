import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { KEY_REFRESH_MS, type ReceiveResult } from "../src/domain/inbox";
import { handleQueue } from "../src/jobs/queue";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../src/platform/identity-bounds";
import type { StoreStub } from "../src/platform/store-client";
import { sql } from "./api-helpers";
import { countingStore, harness, inboxDeps, NOW } from "./app-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD } from "./helpers";
import { MASTODON, mastodonActor, signedInit, type TestActor } from "./inbox-helpers";
import { accountId, ALICE, ALICE_URI, AS, followed, setup } from "./inbox-status-helpers";
import { storeReceive } from "./inbox-store-helpers";

// #1781: an inbound Follow or Block whose id is past ACTIVITY_ID_LIMIT (4,096 JSON-escaped UTF-8 bytes) is ignored,
// by parseActivity (unsupported, so receiveActivity is never called) and by the follow and block handlers
// (id-past-bound) before anything is read (ID-7, RES-2; docs/mastodon-deviations.md, "Inbound Follow and Block ids").

const FILLS = ["\u0000", "\u0001", '"', "\u{1F600}"];
const TYPES = ["Follow", "Block"] as const;

// An id of the actor's origin whose JSON-escaped UTF-8 bytes are exactly `bytes`, filled with `fill`.
function idOfBytes(origin: string, bytes: number, fill: string): string {
  const prefix = `${origin}/payloads/`;
  const unit = new TextEncoder().encode(JSON.stringify(fill)).length - 2;
  const count = Math.floor((bytes - prefix.length) / unit);
  const id = `${prefix}${"a".repeat(bytes - prefix.length - count * unit)}${fill.repeat(count)}`;
  expect(new TextEncoder().encode(JSON.stringify(id)).length - 2).toBe(bytes);
  return id;
}

const activityOf = (actor: TestActor, type: "Follow" | "Block", id: string) => ({
  "@context": AS,
  id,
  type,
  actor: actor.uri,
  object: ALICE_URI,
});

// Every row of every table, to show that a request wrote nothing. The instance actor's key is left out: it is created
// once, by the first signed fetch (the sender's key, ensureInstanceActorKey), whatever the activity.
function everyRow(store: StoreStub): Promise<string> {
  return runInDurableObject(store, (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
      )
      .toArray()
      .map(({ name }) => {
        const rows = state.storage.sql
          .exec(
            name === "instance_settings"
              ? "SELECT * FROM instance_settings WHERE name <> 'instance_actor_key'"
              : `SELECT * FROM "${name}"`,
          )
          .toArray();
        return `${name}: ${JSON.stringify(rows)}`;
      })
      .join("\n"),
  );
}

// What a refused Follow or Block must leave as it was.
async function relationships(store: StoreStub) {
  return {
    follows: await sql(store, "SELECT * FROM follows ORDER BY id"),
    blocks: await sql(store, "SELECT * FROM blocks ORDER BY id"),
    outbound: await sql(store, "SELECT * FROM outbound_activities ORDER BY id"),
    notifications: await sql(store, "SELECT * FROM notifications ORDER BY id"),
    retractions: await sql(store, "SELECT * FROM inbound_retractions ORDER BY actor_uri, target_uri"),
  };
}

const hexOf = (text: string) =>
  [...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");

describe("an inbound Follow or Block id past ACTIVITY_ID_LIMIT (#1781)", () => {
  // T1 (a): through the Worker, from an actor Kopje has not stored: 4,097 bytes changes nothing in the Store, the
  // actor included; 4,096 bytes applies, stored byte for byte.
  it.each(TYPES.flatMap((type) => FILLS.map((fill) => [type, fill] as const)))(
    "a %s through the inbox, filled with %j: 4,097 bytes writes nothing, 4,096 applies",
    async (type, fill) => {
      const t = await setup();
      const actor = await mastodonActor(t.web, "cold");
      const at = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT, fill);
      const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, fill);
      expect(withinIdentityBound(at, ACTIVITY_ID_LIMIT)).toBe(true);
      expect(withinIdentityBound(past, ACTIVITY_ID_LIMIT)).toBe(false);
      const before = await everyRow(t.store);
      expect(await t.post(actor, activityOf(actor, type, past))).toBe(202);
      expect(await everyRow(t.store)).toEqual(before);
      expect(await accountId(t.store, actor.uri)).toBeUndefined();
      expect(await t.post(actor, activityOf(actor, type, at))).toBe(202);
      const table = type === "Follow" ? "follows" : "blocks";
      expect(await sql(t.store, `SELECT hex(uri) AS hex FROM ${table}`)).toEqual([{ hex: hexOf(at) }]);
    },
  );

  // T1 (b): the Store's receive, called directly for a stored actor: id-past-bound, nothing written.
  it.each(TYPES.flatMap((type) => FILLS.map((fill) => [type, fill] as const)))(
    "a %s received by the Store directly, filled with %j: id-past-bound at 4,097 bytes",
    async (type, fill) => {
      const t = await setup();
      const actor = await mastodonActor(t.web, "bob");
      await followed(t, actor);
      const before = await relationships(t.store);
      const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, fill);
      expect(await storeReceive(t.store, actor.uri, { type, id: past, object: ALICE_URI })).toMatchObject({
        applied: false,
        reason: "id-past-bound",
      });
      expect(await relationships(t.store)).toEqual(before);
      const at = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT, fill);
      expect(await storeReceive(t.store, actor.uri, { type, id: at, object: ALICE_URI })).toMatchObject({
        applied: true,
        reason: type === "Follow" ? "followed" : "blocked",
      });
    },
  );

  // The handlers check the bound before any read: to an account Kopje does not hold, the answer is id-past-bound,
  // not unknown-target.
  it.each(TYPES)("a %s past the bound to an unknown account: id-past-bound before any read", async (type) => {
    const t = await setup();
    const actor = await mastodonActor(t.web, "bob");
    await followed(t, actor);
    const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, "a");
    const nobody = ALICE_URI.replace("/alice", "/nobody");
    expect(await storeReceive(t.store, actor.uri, { type, id: past, object: nobody })).toMatchObject({
      applied: false,
      reason: "id-past-bound",
    });
    // The guarded branch: within the bound, the same activity reaches the target's read.
    const at = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT, "a");
    expect(await storeReceive(t.store, actor.uri, { type, id: at, object: nobody })).toMatchObject({
      applied: false,
      reason: "unknown-target",
    });
  });

  // T1 (c): a Follow from a sender the target blocks is refused with a Reject and its id recorded, but not past the
  // bound: no Reject and no retraction.
  it("a Follow past the bound from a sender the target blocks: no Reject, no retraction", async () => {
    const t = await setup();
    const actor = await mastodonActor(t.web, "bob");
    await followed(t, actor);
    const id = (await accountId(t.store, actor.uri))!;
    await sql(t.store, "DELETE FROM follows");
    await sql(t.store, "INSERT INTO blocks (account_id, target_account_id) VALUES (?, ?)", ALICE, id);
    const before = await relationships(t.store);
    const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, "a");
    expect(await storeReceive(t.store, actor.uri, { type: "Follow", id: past, object: ALICE_URI })).toMatchObject({
      applied: false,
      reason: "id-past-bound",
    });
    expect(await relationships(t.store)).toEqual(before);
    // The guarded branch: within the bound, the same Follow is refused with a Reject.
    const at = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT, "a");
    expect(await storeReceive(t.store, actor.uri, { type: "Follow", id: at, object: ALICE_URI })).toMatchObject({
      applied: true,
      reason: "follow-rejected",
    });
  });

  // T1 (d): key verification still applies, so a stale stored key whose actor answers 410 starts the actor's
  // deletion, as for any activity the inbox does not apply.
  it("a Follow past the bound under a stale stored key whose actor answers 410 starts the actor's deletion", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    await sql(t.store, "UPDATE remote_keys SET fetched_at = ?", NOW - KEY_REFRESH_MS);
    t.web.fail(bob.uri, 410);
    const live = () => sql(t.store, "SELECT 1 AS x FROM accounts WHERE uri = ? AND deleted_at IS NULL", bob.uri);
    expect(await live()).toEqual([{ x: 1 }]);
    const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, "a");
    expect(await t.post(bob, activityOf(bob, "Follow", past))).toBe(202);
    expect(await live()).toEqual([]);
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE uri = ?", past)).toEqual([]);
  });

  // T1 (e): spooled during maintenance and replayed by the queue consumer, from an actor Kopje has not stored: the
  // Store's receive is never called and the actor stays unknown.
  it.each(TYPES)("a %s past the bound spooled and replayed: receiveActivity is never called", async (type) => {
    const t = await setup();
    const counting = countingStore(t.store);
    const web = t.web;
    const federation = { keygen: fixtureKeyGen, loader: web.loader };
    const maintenance = harness(counting.stub, { MAINTENANCE: "readonly" }, BUILD, federation);
    const cold = await mastodonActor(web, "cold");
    const past = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT + 1, "a");
    const response = await maintenance.request(
      "/inbox",
      await signedInit(cold, "/inbox", activityOf(cold, type, past)),
    );
    expect(response.status).toBe(202);
    expect(maintenance.queue.pending.map((message) => (message.body as { kind?: string }).kind)).toEqual(["spool"]);
    counting.records.length = 0;
    const deps = inboxDeps(() => counting.stub, web.loader);
    await maintenance.queue.deliver((batch) =>
      handleQueue(batch, { ...maintenance.env, MAINTENANCE: "off" } as Env, deps),
    );
    expect(maintenance.queue.pending).toEqual([]);
    expect(counting.calls).not.toContain("receiveActivity");
    expect(await accountId(t.store, cold.uri)).toBeUndefined();
    // The guarded path: within the bound, the same replay calls the Store's receive, which applies it.
    const at = idOfBytes(MASTODON, ACTIVITY_ID_LIMIT, "a");
    await maintenance.request("/inbox", await signedInit(cold, "/inbox", activityOf(cold, type, at)));
    await maintenance.queue.deliver((batch) =>
      handleQueue(batch, { ...maintenance.env, MAINTENANCE: "off" } as Env, deps),
    );
    expect(
      (counting.records.findLast((record) => record.name === "receiveActivity")?.answer as ReceiveResult)?.reason,
    ).toBe(type === "Follow" ? "followed" : "blocked");
  });
});

import { describe, expect, it } from "vitest";

import { PURGE_BATCH } from "../src/domain/inbox";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { MASTODON, mastodonActor, type TestActor } from "./inbox-helpers";
import { announce, AS, DAVE_URI, followed, mastodonNote, OTHER, type Setup, setup } from "./inbox-status-helpers";
import { jobsRung, moveActivity, withoutCollections } from "./move-helpers";

// A store of a remote actor that leaves a collection sync waiting (StoredActor.syncWaiting) rings the jobs queue, so
// the sync runs at once rather than at the next cron: search resolution's account (by URI and by address) and status
// author, the inbox's fetched author (new and stale) and Move target, and the refresh of the holder a resolved handle
// takes (/authorize_interaction: test/interaction.test.ts; mentions: test/mention-resolution.test.ts; the job rounds'
// stores: test/job-families.test.ts). Each runs for an actor whose document names its collections and none to move to
// (listed), for one naming no collection and a destination Kopje does not know (moved: its pending move), which ring,
// and for one naming neither (bare), which rings nothing.

const DEST = `${OTHER}/users/dest`;

type Kind = "listed" | "moved" | "bare";
const KINDS = [
  ["rings for a listed actor", "listed"],
  ["rings for a moved actor", "moved"],
  ["rings for none otherwise", "bare"],
] as const satisfies readonly (readonly [string, Kind])[];

const syncs = (t: Setup, uri: string) =>
  sql(t.store, "SELECT 1 FROM collection_syncs s JOIN accounts a ON a.id = s.account_id WHERE a.uri = ?", uri);

// An actor whose document names its collections (listed), or none, and DEST as its movedTo (moved) or none (bare).
async function actor(t: Setup, username: string, key: number, kind: Kind): Promise<TestActor> {
  const served = await mastodonActor(t.web, username, { key });
  if (kind !== "listed") {
    t.web.serve(served.uri, { ...withoutCollections(served.document), ...(kind === "moved" ? { movedTo: DEST } : {}) });
  }
  return served;
}

// WebFinger at `username`@mastodon.example naming `uri`.
function webfinger(t: Setup, username: string, uri: string): void {
  t.web.serve(
    `${MASTODON}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${username}@mastodon.example`)}`,
    {
      subject: `acct:${username}@mastodon.example`,
      links: [{ rel: "self", type: "application/activity+json", href: uri }],
    },
    "application/jrd+json",
  );
}

describe("the doorbell for a collection sync", () => {
  it.each(KINDS)("search resolution of an account %s", async (_name, kind) => {
    const t = await setup();
    const carol = await actor(t, "carol", 2, kind);
    const found = await t.api<{ accounts: unknown[] }>(
      `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent(carol.uri)}`,
    );
    expect(found.body.accounts).toHaveLength(1);
    expect(await syncs(t, carol.uri)).toHaveLength(kind === "bare" ? 0 : 1);
    expect(jobsRung(t.queue)).toBe(kind !== "bare");
  });

  it.each(KINDS)("search resolution of an account's address %s", async (_name, kind) => {
    const t = await setup();
    const carol = await actor(t, "carol", 2, kind);
    webfinger(t, "carol", carol.uri);
    const found = await t.api<{ accounts: unknown[] }>(
      `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent("@carol@mastodon.example")}`,
    );
    expect(found.body.accounts).toHaveLength(1);
    expect(jobsRung(t.queue)).toBe(kind !== "bare");
  });

  it.each(KINDS)("search resolution of a status %s", async (_name, kind) => {
    const t = await setup();
    const carol = await actor(t, "carol", 2, kind);
    const note = mastodonNote(carol);
    t.web.serve(note.id, { "@context": AS, ...note });
    const found = await t.api<{ statuses: unknown[] }>(
      `/api/v2/search?resolve=true&type=statuses&q=${encodeURIComponent(note.id)}`,
    );
    expect(found.body.statuses).toHaveLength(1);
    expect(await syncs(t, carol.uri)).toHaveLength(kind === "bare" ? 0 : 1);
    expect(jobsRung(t.queue)).toBe(kind !== "bare");
  });

  // A sync a round holds under a live lease is not due when it is asked for again (requestCollectionSync): the second
  // resolution makes a new generation of it and rings nothing.
  it("rings for none when a round holds the actor's sync", async () => {
    const t = await setup();
    const carol = await actor(t, "carol", 2, "listed");
    const query = `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent(carol.uri)}`;
    expect((await t.api<{ accounts: unknown[] }>(query)).body.accounts).toHaveLength(1);
    expect(jobsRung(t.queue)).toBe(true);
    await sql(t.store, "UPDATE collection_syncs SET token = 'held', due_at = ?", Number.MAX_SAFE_INTEGER);
    t.queue.pending.length = 0;
    expect((await t.api<{ accounts: unknown[] }>(query)).body.accounts).toHaveLength(1);
    expect(await sql(t.store, "SELECT generation FROM collection_syncs")).toEqual([{ generation: 2 }]);
    expect(jobsRung(t.queue)).toBe(false);
  });

  // D7: a resolved handle another stored row holds invalidates the holder and asks for its refresh, at most once per
  // ACCOUNT_STALE_MS (handle_refreshed_at). The claimant names no collection, so only the holder's refresh rings.
  it.each([
    ["rings for the holder's refresh", null],
    ["rings for none when the holder's refresh was asked for lately", "now"],
  ] as const)("a resolved handle another account holds %s", async (_name, refreshed) => {
    const t = await setup();
    const holder = `${MASTODON}/users/old-carol`;
    await sql(
      t.store,
      `INSERT INTO accounts (id, uri, username, domain, inbox_url, handle_refreshed_at)
			VALUES ('400000000000000001', ?1, 'carol', 'mastodon.example', ?1 || '/inbox', ?2)`,
      holder,
      refreshed === null ? null : NOW,
    );
    const carol = await actor(t, "carol", 2, "bare");
    webfinger(t, "carol", carol.uri);
    const found = await t.api<{ accounts: unknown[] }>(
      `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent("@carol@mastodon.example")}`,
    );
    expect(found.body.accounts).toHaveLength(1);
    expect(await sql(t.store, "SELECT username FROM accounts WHERE uri = ?", holder)).toEqual([
      { username: "! 400000000000000001" },
    ]);
    expect(await syncs(t, carol.uri)).toEqual([]);
    expect(await syncs(t, holder)).toHaveLength(refreshed === null ? 1 : 0);
    expect(jobsRung(t.queue)).toBe(refreshed === null);
  });

  // A 410 at a stored actor's own URI deletes it under the revision read (actor-gone.ts); a purge left with a batch
  // after the first, synchronous one is the job rounds', so the resolution rings for it.
  it.each([
    ["rings for a purge left with a batch", PURGE_BATCH * 2],
    ["rings for none when the first batch ends the purge", 1],
  ] as const)("search resolution of a gone actor %s", async (_name, statuses) => {
    const t = await setup();
    const carol = await actor(t, "carol", 2, "bare");
    await followed(t, carol);
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT printf('3%017d', i), ?2 || '/statuses/' || i, (SELECT id FROM accounts WHERE uri = ?2), 'public',
				'2026-10-01T00:00:00.000Z' FROM n`,
      statuses,
      carol.uri,
    );
    t.web.fail(carol.uri, 410);
    t.queue.pending.length = 0;
    const found = await t.api<{ accounts: unknown[] }>(
      `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent(carol.uri)}`,
    );
    expect(found.body.accounts).toEqual([]);
    expect(await sql(t.store, "SELECT 1 FROM inbound_jobs WHERE kind = 'purge' AND key = ?", carol.uri)).toHaveLength(
      1,
    );
    expect(jobsRung(t.queue)).toBe(statuses > 1);
  });

  it.each(KINDS)("the inbox's fetched author %s", async (_name, kind) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const carol = await actor(t, "carol", 2, kind);
    const note = mastodonNote(carol);
    t.web.serve(note.id, { "@context": AS, ...note });
    t.queue.pending.length = 0;
    expect(await t.post(bob, announce(bob, note.id))).toBe(202);
    expect(await syncs(t, carol.uri)).toHaveLength(kind === "bare" ? 0 : 1);
    expect(jobsRung(t.queue)).toBe(kind !== "bare");
  });

  // The sender's key misses, so its fresh document is stored (pending) by the first Store call, which asks for the
  // boosted note; the next call, under the revision read before that store, uses the stored sender. The ring the
  // first call asked for is kept.
  it("rings for the sender a first Store call left pending, after a later call that rings for none", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const rotated = await mastodonActor(t.web, "bob", { key: 2 });
    t.web.serve(rotated.uri, { ...rotated.document, movedTo: DEST });
    const carol = await actor(t, "carol", 3, "bare");
    const note = mastodonNote(carol);
    t.web.serve(note.id, { "@context": AS, ...note });
    t.queue.pending.length = 0;
    expect(await t.post(rotated, announce(rotated, note.id))).toBe(202);
    expect(await sql(t.store, "SELECT move_pending AS pending FROM accounts WHERE uri = ?", bob.uri)).toEqual([
      { pending: 1 },
    ]);
    expect(jobsRung(t.queue)).toBe(true);
  });

  // A stale author is refetched (applyRefresh) before the boost is stored: one whose refetch answers 404 stores
  // nothing; one whose refetched document names its collections or a pending move asks for its sync. The author was
  // first stored by its own Follow, which rang for itself in that request.
  it.each([
    ...KINDS.map(([name, kind]) => [name, kind, 200] as const),
    ["rings for none when the refetch stores nothing", "moved", 404] as const,
  ])("the inbox's stale author %s", async (_name, kind, status) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const carol = await actor(t, "carol", 2, kind);
    expect(
      await t.post(carol, {
        "@context": AS,
        id: `${carol.uri}#follows/1`,
        type: "Follow",
        actor: carol.uri,
        object: DAVE_URI,
      }),
    ).toBe(202);
    await sql(t.store, "DELETE FROM collection_syncs");
    await sql(t.store, "UPDATE accounts SET fetched_at = '2000-01-01T00:00:00.000Z' WHERE uri = ?", carol.uri);
    const note = mastodonNote(carol);
    t.web.serve(note.id, { "@context": AS, ...note });
    if (status === 404) {
      t.web.fail(carol.uri, 404);
    }
    t.queue.pending.length = 0;
    const from = t.web.fetched.length;
    expect(await t.post(bob, announce(bob, note.id))).toBe(202);
    expect(t.web.fetched.slice(from)).toContain(carol.uri);
    const rings = status === 200 && kind !== "bare";
    expect(await syncs(t, carol.uri)).toHaveLength(rings ? 1 : 0);
    expect(jobsRung(t.queue)).toBe(rings);
  });

  // Bob follows dave, so no local account follows bob: the migration ends at its first batch and severs nothing, and
  // only the target's store can ring.
  it.each(KINDS)("the inbox's Move target %s", async (_name, kind) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await t.post(bob, { "@context": AS, id: `${bob.uri}#follows/1`, type: "Follow", actor: bob.uri, object: DAVE_URI });
    const bob2 = await mastodonActor(t.web, "bob2", { key: 2 });
    const document = kind === "listed" ? bob2.document : withoutCollections(bob2.document);
    t.web.serve(bob2.uri, { ...document, alsoKnownAs: [bob.uri], ...(kind === "moved" ? { movedTo: DEST } : {}) });
    t.queue.pending.length = 0;
    const move = moveActivity(bob, bob2.uri);
    expect(await t.post(bob, move)).toBe(202);
    expect(
      await sql(t.store, "SELECT done_at IS NOT NULL AS done FROM inbound_jobs WHERE key = ?", String(move.id)),
    ).toEqual([{ done: 1 }]);
    expect(await syncs(t, bob2.uri)).toHaveLength(kind === "bare" ? 0 : 1);
    expect(jobsRung(t.queue)).toBe(kind !== "bare");
  });
});

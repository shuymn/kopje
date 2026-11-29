import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { Db } from "../src/db/sql";
import { FEATURED_COUNT_WINDOW, MAX_FEATURED_TAGS } from "../src/domain/featured-tags";
import { PURGE_BATCH } from "../src/domain/inbox";
import {
  QUOTE_AUTHOR_FETCHES,
  QUOTE_BACKOFF_MS,
  QUOTE_HOPS,
  QUOTE_LEASE_MS,
  type QuoteVerification,
} from "../src/domain/quotes";
import { ACCOUNT_STALE_MS } from "../src/domain/remote-actors";
import {
  ALL_PARTS,
  type CollectionCounts,
  MAX_REMOTE_PINS,
  MAX_SYNC_ATTEMPTS,
  PART_NETWORK,
  SYNC_LEASE_MS,
  SYNC_RETRY_MS,
} from "../src/domain/remote-collections";
import { webfingerUrl } from "../src/domain/remote-statuses";
import { suspendRemote } from "../src/domain/remote-suspension";
import {
  COLLECTION_SYNCS_PER_ROUND,
  MAX_FEATURED_TAG_PAGES,
  NETWORK_CAPS,
  PART_DOCUMENTS,
  partsFitRound,
  syncCollections,
} from "../src/federation/collections";
import { LIKE_TYPES, parseActivity } from "../src/federation/inbound";
import { processInbox } from "../src/federation/inbox";
import { DOCUMENT_BODY_LIMIT, MAX_REDIRECTS, REQUEST_MAX_BYTES, REQUEST_MAX_FETCHES } from "../src/federation/loader";
import { verifyQuotes } from "../src/federation/quotes";
import type { SpoolMessage } from "../src/federation/spool";
import { handleQueue, jobsRound } from "../src/jobs/queue";
import type { StoreStub } from "../src/platform/store-client";
import { StoreUnavailableError } from "../src/platform/store-errors";
import { MAX_ACCOUNT_COUNT } from "../src/platform/stored-bounds";
import { sql } from "./api-helpers";
import { countingStore, harness, inboxDeps, NOW } from "./app-helpers";
import { blockDomain } from "./domain-block-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD, runStoreJobs } from "./helpers";
import { LOCAL, MASTODON, mastodonActor, serveWebFinger, signedInit, type TestActor } from "./inbox-helpers";
import {
  accountId,
  ALICE,
  ALICE_URI,
  AS,
  create,
  DAVE,
  followed,
  mastodonNote,
  nextId,
  type Note,
  OTHER,
  PUBLIC,
  remove,
  type Setup,
  setup,
  statusRow,
  update,
} from "./inbox-status-helpers";
import { storeReceive } from "./inbox-store-helpers";
import { quoting, serveFeatured, serveStamp } from "./quote-helpers";
import { generationRequests, NETWORK_READ } from "./sync-generation-helpers";

// A remote account's pinned statuses, featured hashtags and hide_collections (Mastodon 4.5's ActivityPub::Activity::Add
// and Remove, FetchFeaturedCollectionService, FetchFeaturedTagsCollectionService and
// ProcessAccountService#set_fetchable_attributes!): learned from Add and Remove and from its collections, and shown by
// the profile endpoints through the same rules as a local account's.

type Status = { id: string; uri: string };
type FeaturedTag = { name: string; statuses_count: string; last_status_at: string | null };
type Account = { id: string; hide_collections: boolean | null };

function featuredOf(actor: TestActor): string {
  return `${actor.uri}/collections/featured`;
}

function addOrRemove(type: "Add" | "Remove", actor: TestActor, object: unknown, target = featuredOf(actor)) {
  return {
    "@context": AS,
    id: `${actor.uri}#${type.toLowerCase()}-${nextId()}`,
    type,
    actor: actor.uri,
    target,
    object,
  };
}

function hashtag(name: string) {
  return { type: "Hashtag", href: `${MASTODON}/tags/${name.toLowerCase()}`, name: `#${name}` };
}

async function pinned(t: Setup, accountId: string, as: "alice" | "dave" | null): Promise<string[]> {
  const response = await t.api<Status[]>(`/api/v1/accounts/${accountId}/statuses?pinned=true`, as);
  expect(response.status).toBe(200);
  return response.body.map((status) => status.uri);
}

async function featuredTags(t: Setup, accountId: string): Promise<FeaturedTag[]> {
  const response = await t.api<FeaturedTag[]>(`/api/v1/accounts/${accountId}/featured_tags`, null);
  expect(response.status).toBe(200);
  return response.body;
}

const rows = (t: Setup, table: string) => sql<{ n: number }>(t.store, `SELECT count(*) AS n FROM ${table}`);

// The author's Create of `note`, delivered, with `note` served at its id as the author's server serves every status it
// posted (a sync fetches every listed status again, those Kopje stores included).
async function posted(t: Setup, author: TestActor, note: Note): Promise<void> {
  t.web.serve(note.id, { "@context": AS, ...note });
  expect(await t.post(author, create(author, note))).toBe(202);
}

// A jobs round whose collection syncs' `committed` call (a 410 settlement or a pin completion) starts a purge or a
// removal, after which the round's `next` call throws an ordinary error: the family keeps the started work at its error
// boundary (queue.ts FamilyProgress.pending), and the round asks for the round that runs its batches, once. Fails if
// the started work waits for cron.
async function keptOnThrow(
  t: Setup,
  committed: "actorGone" | "completePinFetches",
  next: "completeDocumentRefresh" | "claimCollectionSync",
): Promise<void> {
  t.queue.pending.length = 0;
  let started = false;
  let thrown = false;
  const store = new Proxy(t.store, {
    get(target, key) {
      if (key === next && started && !thrown) {
        thrown = true;
        return () => Promise.reject(new Error("test: the next call fails"));
      }
      if (key === "actorGone" && committed === key) {
        return async (build: string, input: Parameters<StoreStub["actorGone"]>[1]) => {
          const answer = await target.actorGone(build, input);
          started ||= answer.jobsPending;
          return answer;
        };
      }
      if (key === "completePinFetches" && committed === key) {
        return async (build: string, input: Parameters<StoreStub["completePinFetches"]>[1]) => {
          const answer = await target.completePinFetches(build, input);
          started ||= answer.jobsPending;
          return answer;
        };
      }
      return Reflect.get(target, key) as unknown;
    },
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await jobsRound(
      { ...t.env, MAINTENANCE: "off" } as unknown as Env,
      inboxDeps(() => store, t.web.loader),
    );
    expect(errors.mock.calls.map(([entry]) => (entry as { family?: string }).family)).toContain("collections");
  } finally {
    errors.mockRestore();
  }
  expect([started, thrown]).toEqual([true, true]);
  expect(t.queue.pending.map((m) => m.body)).toEqual([{ kind: "inbound-jobs" }]);
}

// A round of jobs' syncs, as the Queue's and cron's rounds run them, until none waits.
function deps(t: Setup, loader: Parameters<typeof inboxDeps>[1] = t.web.loader, store: StoreStub = t.store) {
  return inboxDeps(() => store, loader);
}

async function sync(t: Setup, loader: Parameters<typeof inboxDeps>[1] = t.web.loader, now = NOW): Promise<void> {
  const at = { ...deps(t, loader), now: () => now };
  for (let round = 0; round < 5 && (await syncCollections(t.env, at)); round++) {
    // Another sync waits.
  }
  expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
}

// The Store, with `after` run once a call of `method` has returned (a point between two steps of a round).
function storeWithHook(t: Setup, method: string, after: () => Promise<void>) {
  const stub = t.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return new Proxy(t.store, {
    get(_target, key: string) {
      if (key === method) {
        return async (...args: unknown[]) => {
          const result = await stub[key]!(...args);
          await after();
          return result;
        };
      }
      return (...args: unknown[]) => stub[key]!(...args);
    },
  });
}

describe("learning a remote account’s collections from Add and Remove", () => {
  it("pins and unpins its statuses and features its hashtags, shown with the audience rules", async () => {
    const clock = { now: NOW };
    const t = await setup(clock);
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const open = mastodonNote(bob, { tag: [hashtag("Cats")] });
    const followersOnly = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    expect(await t.post(bob, create(bob, open))).toBe(202);
    expect(await t.post(bob, create(bob, followersOnly))).toBe(202);

    expect(await t.post(bob, addOrRemove("Add", bob, open.id))).toBe(202);
    clock.now += 1000;
    expect(await t.post(bob, addOrRemove("Add", bob, followersOnly.id))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("Cats")))).toBe(202);
    // Mastodon sends a featured hashtag's Add to the featured collection; Kopje also takes it to featuredTags.
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("Dogs"), `${bob.uri}/collections/tags`))).toBe(202);

    // Newest pin first. The followers-only pin is shown to alice, who follows bob, and to nobody else.
    expect(await pinned(t, bobId, "alice")).toEqual([followersOnly.id, open.id]);
    expect(await pinned(t, bobId, "dave")).toEqual([open.id]);
    expect(await pinned(t, bobId, null)).toEqual([open.id]);
    // Counted from the statuses Kopje has, as FeaturedTag#reset_data counts them.
    expect(await featuredTags(t, bobId)).toEqual([
      expect.objectContaining({ name: "Cats", statuses_count: "1", last_status_at: "2026-10-11" }),
      expect.objectContaining({ name: "Dogs", statuses_count: "0", last_status_at: null }),
    ]);

    // A later status with a featured hashtag counts, and its deletion uncounts it (RemoveStatusService).
    const later = mastodonNote(bob, { tag: [hashtag("cats")], published: "2026-10-11T13:00:00Z" });
    expect(await t.post(bob, create(bob, later))).toBe(202);
    expect((await featuredTags(t, bobId))[0]).toMatchObject({ statuses_count: "2" });
    expect(await t.post(bob, remove(bob, later.id))).toBe(202);
    expect((await featuredTags(t, bobId))[0]).toMatchObject({ statuses_count: "1", last_status_at: "2026-10-11" });

    expect(await t.post(bob, addOrRemove("Remove", bob, open.id))).toBe(202);
    expect(await t.post(bob, addOrRemove("Remove", bob, hashtag("cats")))).toBe(202);
    expect(await pinned(t, bobId, "alice")).toEqual([followersOnly.id]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Dogs"]);
  });

  it("fetches an Add’s status as the instance actor, not the inbox’s recipient, when no follower may sign", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    // Alice, bob's one local follower, is suspended; the Add arrives at dave's personal inbox.
    await sql(
      t.store,
      "UPDATE local_accounts SET suspended_at = '2026-01-01T00:00:00.000Z' WHERE account_id = ?",
      ALICE,
    );
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    expect(await t.post(bob, addOrRemove("Add", bob, note.id), { path: "/ap/users/dave/inbox" })).toBe(202);
    expect(t.web.signers[t.web.fetched.indexOf(note.id)]).toBe("https://kopje.test/actor#main-key");
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
  });

  it("checks the follower again when it loads its key: one no longer eligible does not sign", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    const featured = featuredOf(bob);
    t.web.serve(featured, { "@context": AS, id: featured, type: "OrderedCollection", orderedItems: [note.id] });
    await followed(t, bob);
    // Alice unfollows bob after the round claimed the sync (naming her), before her key is loaded.
    const store = storeWithHook(t, "claimCollectionSync", async () => {
      await sql(t.store, "DELETE FROM follows WHERE account_id = ?", ALICE);
    });
    const unfollowing = { ...deps(t), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, unfollowing)); round++) {
      // Until no sync is due.
    }
    const signed = t.web.fetched.flatMap((url, i) => (url === featured || url === note.id ? [t.web.signers[i]] : []));
    expect(signed.length).toBeGreaterThan(0);
    expect(signed.every((signer) => signer === "https://kopje.test/actor#main-key")).toBe(true);
  });

  it("links a featured hashtag to the remote account, never to a local one of the same username", async () => {
    const t = await setup();
    // A remote alice, and the local alice, each featuring #cats.
    const remoteAlice = await mastodonActor(t.web, "alice");
    const remoteId = await followed(t, remoteAlice, DAVE);
    expect(await t.post(remoteAlice, addOrRemove("Add", remoteAlice, hashtag("cats")))).toBe(202);
    const local = await t.request("/api/v1/featured_tags", {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "cats" }),
    });
    expect(local.status).toBe(200);
    const [remoteUrl] = (await featuredTags(t, remoteId)).map((tag) => (tag as FeaturedTag & { url: string }).url);
    const [localUrl] = (await featuredTags(t, ALICE)).map((tag) => (tag as FeaturedTag & { url: string }).url);
    expect(remoteUrl).toBe("https://kopje.test/@alice@mastodon.example/tagged/cats");
    expect(localUrl).toBe("https://kopje.test/@alice/tagged/cats");
    // The remote one leads to the remote profile; the local one is the local page.
    const remote = await t.request(new URL(remoteUrl!).pathname);
    expect([remote.status, remote.headers.get("location")]).toEqual([302, `${MASTODON}/@alice`]);
    expect((await t.request(new URL(localUrl!).pathname)).status).toBe(200);
    expect((await t.request("/@nobody@mastodon.example/tagged/cats")).status).toBe(404);
  });

  it("fetches a status it does not have yet as a local follower, for an Add at the shared inbox", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    // Followers-only, served only to a fetch signed by alice, who follows bob.
    const note = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    t.web.serve(note.id, { "@context": AS, ...note });
    t.web.signedOnly.set(note.id, `${ALICE_URI}#main-key`);
    expect(await t.post(bob, addOrRemove("Add", bob, note.id), { path: "/inbox" })).toBe(202);
    expect(t.web.fetched).toContain(note.id);
    expect(await pinned(t, bobId, "alice")).toEqual([note.id]);
    expect(await pinned(t, bobId, "dave")).toEqual([]);
  });

  // The Add's need designates a follower's key or the instance's (DATA-7), and carries that signer chosen in the
  // round that asked (domain/inbox.ts fetchPreparation): no signer read follows, whichever signs.
  it.each([
    ["a local follower", true, `${ALICE_URI}#main-key`],
    ["the instance actor, its one follower suspended, at dave’s inbox", false, "https://kopje.test/actor#main-key"],
  ])("signs an Add’s status as %s with the signer its need carried", async (_name, eligible, signer) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    if (!eligible) {
      await sql(
        t.store,
        "UPDATE local_accounts SET suspended_at = '2026-01-01T00:00:00.000Z' WHERE account_id = ?",
        ALICE,
      );
    }
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    const { stub, calls, records } = countingStore(t.store);
    const h = harness(stub, {}, BUILD, { keygen: fixtureKeyGen, loader: t.web.loader });
    const path = eligible ? "/inbox" : "/ap/users/dave/inbox";
    const add = addOrRemove("Add", bob, note.id);
    expect((await h.request(path, await signedInit(bob, path, add))).status).toBe(202);
    expect(calls).toEqual(["inboxGate", "receiveActivity", "receiveActivity"]);
    const need = records[1]?.answer as {
      need?: { signer: unknown; prefetch: { signer: { username: string | null } } };
    };
    expect(need.need?.prefetch.signer.username).toBe(eligible ? "alice" : null);
    expect(t.web.signers[t.web.fetched.indexOf(note.id)]).toBe(signer);
  });

  it("ignores a forged Add: another actor’s, to a collection on another host, of another account’s status", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const mallory = await mastodonActor(t.web, "mallory", { key: 2 });
    const bobId = await followed(t, bob);
    const malloryId = await followed(t, mallory);
    const bobs = mastodonNote(bob);
    const mallorys = mastodonNote(mallory);
    expect(await t.post(bob, create(bob, bobs))).toBe(202);
    expect(await t.post(mallory, create(mallory, mallorys))).toBe(202);

    // Mallory adds bob's status to bob's collection, or to her own.
    expect(await t.post(mallory, addOrRemove("Add", mallory, bobs.id, featuredOf(bob)))).toBe(202);
    expect(await t.post(mallory, addOrRemove("Add", mallory, bobs.id))).toBe(202);
    expect(await t.post(mallory, addOrRemove("Add", mallory, hashtag("Cats"), featuredOf(bob)))).toBe(202);
    // Bob adds to a collection on another host, or one his document does not name.
    expect(await t.post(bob, addOrRemove("Add", bob, bobs.id, `${OTHER}/users/bob/collections/featured`))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, bobs.id, `${bob.uri}/collections/other`))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("Cats"), `${OTHER}/tags`))).toBe(202);
    // Bob adds mallory's status (on his own host) to his own collection, and a hashtag that is not a valid name.
    expect(await t.post(bob, addOrRemove("Add", bob, mallorys.id))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, { type: "Hashtag", name: "#not a tag" }))).toBe(202);

    expect(await rows(t, "status_pins")).toEqual([{ n: 0 }]);
    expect(await rows(t, "featured_tags")).toEqual([{ n: 0 }]);
    expect(await pinned(t, bobId, "alice")).toEqual([]);
    expect(await pinned(t, malloryId, "alice")).toEqual([]);

    // Mallory removes bob's pin: it stays.
    expect(await t.post(bob, addOrRemove("Add", bob, bobs.id))).toBe(202);
    expect(await t.post(mallory, addOrRemove("Remove", mallory, bobs.id, featuredOf(bob)))).toBe(202);
    expect(await t.post(mallory, addOrRemove("Remove", mallory, bobs.id))).toBe(202);
    expect(await pinned(t, bobId, "alice")).toEqual([bobs.id]);
  });

  it("counts a remote featured hashtag over its newest stored statuses, whatever happened to them", async () => {
    const clock = { now: NOW };
    const t = await setup(clock);
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    // The count computed apart: bob's newest FEATURED_COUNT_WINDOW statuses that are public or unlisted originals with
    // #cats, and the date of the newest of them.
    const expected = async () => {
      const rows = await sql<{ id: string; visibility: string; reblog: number; at: string; cats: number }>(
        t.store,
        `SELECT id, visibility, reblog_of_id IS NOT NULL AS reblog, published_at AS at,
					EXISTS (SELECT 1 FROM status_tags WHERE status_id = statuses.id AND name = 'cats') AS cats
				FROM statuses WHERE account_id = ?`,
        bobId,
      );
      const window = rows.toSorted((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1)).slice(0, FEATURED_COUNT_WINDOW);
      const counted = window.filter(
        (r) => r.cats === 1 && r.reblog === 0 && (r.visibility === "public" || r.visibility === "unlisted"),
      );
      return {
        name: "cats",
        statuses_count: String(counted.length),
        last_status_at: counted[0]?.at.slice(0, 10) ?? null,
      };
    };
    const shown = async () => {
      const [tag] = await featuredTags(t, bobId);
      return { name: tag?.name, statuses_count: tag?.statuses_count, last_status_at: tag?.last_status_at };
    };
    const notes = [
      mastodonNote(bob, { tag: [hashtag("cats")], published: "2026-10-01T00:00:00Z" }),
      mastodonNote(bob, { published: "2026-10-02T00:00:00Z" }),
      mastodonNote(bob, { tag: [hashtag("cats")], published: "2026-10-03T00:00:00Z" }),
      mastodonNote(bob, {
        tag: [hashtag("cats")],
        to: [`${bob.uri}/followers`],
        cc: [],
        published: "2026-10-04T00:00:00Z",
      }),
    ];
    for (const note of notes) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
    }
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("cats")))).toBe(202);
    expect(await shown()).toEqual({ ...(await expected()), statuses_count: "2", last_status_at: "2026-10-03" });
    // The newest counted status deleted.
    expect(await t.post(bob, remove(bob, notes[2]!.id))).toBe(202);
    expect(await shown()).toEqual(await expected());
    // An edit takes #cats off the oldest, another gives it to the second.
    clock.now += 60_000;
    expect(await t.post(bob, update(bob, { ...notes[0]!, tag: [] }, "2026-10-11T00:01:00Z"))).toBe(202);
    expect(await t.post(bob, update(bob, { ...notes[1]!, tag: [hashtag("cats")] }, "2026-10-11T00:02:00Z"))).toBe(202);
    expect(await shown()).toEqual({ ...(await expected()), statuses_count: "1", last_status_at: "2026-10-02" });
    // FEATURED_COUNT_WINDOW newer statuses without it push the tagged one out of the window.
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT CAST(990000000000000000 + i AS TEXT), ?2 || '/statuses/w' || i, ?3, 'public', '2026-10-05T00:00:00.000Z' FROM n`,
      FEATURED_COUNT_WINDOW,
      bob.uri,
      bobId,
    );
    expect(await shown()).toEqual({ ...(await expected()), statuses_count: "0", last_status_at: null });
    // Learned again, it reads the same.
    expect(await t.post(bob, addOrRemove("Remove", bob, hashtag("cats")))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("cats")))).toBe(202);
    expect(await shown()).toEqual(await expected());
    // Nothing is kept in the row: the read counts.
    expect(await sql(t.store, "SELECT statuses_count, last_status_at FROM featured_tags")).toEqual([
      { statuses_count: 0, last_status_at: null },
    ]);
  });

  // An Add without an id (#1693) is held to the same caps.
  it.each([
    ["with an id", addOrRemove],
    ["without an id", idless],
  ] as const)("keeps at most MAX_REMOTE_PINS pins and MAX_FEATURED_TAGS hashtags, from Adds %s", async (_, adds) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const notes = Array.from({ length: MAX_REMOTE_PINS + 2 }, () => mastodonNote(bob));
    for (const note of notes) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
      expect(await t.post(bob, adds("Add", bob, note.id))).toBe(202);
    }
    for (let i = 0; i < MAX_FEATURED_TAGS + 2; i++) {
      expect(await t.post(bob, adds("Add", bob, hashtag(`tag${i}`)))).toBe(202);
    }
    expect(await rows(t, "status_pins")).toEqual([{ n: MAX_REMOTE_PINS }]);
    expect((await featuredTags(t, bobId)).length).toBe(MAX_FEATURED_TAGS);
  });
});

// Mastodon 4.7.5's Add and Remove carry no id (AddHashtagSerializer, AddNoteSerializer and their Remove pairs list
// type, actor, target and object): applied as one with an id is, under the same rules (ID-6, #1693).
function idless(type: "Add" | "Remove", actor: TestActor, object: unknown) {
  return { "@context": AS, type, actor: actor.uri, target: featuredOf(actor), object };
}

// The inbox's outcome for `activity` in `actor`'s name, signed by `actor` or by `signer`, through `store`.
async function received(
  t: Setup,
  actor: TestActor,
  activity: unknown,
  by: { signer?: TestActor; store?: StoreStub } = {},
) {
  const key = by.signer === undefined ? {} : { keyId: by.signer.keyId, privateKey: by.signer.privateKey };
  const init = await signedInit(actor, "/inbox", activity, key);
  const request = {
    url: `${LOCAL}/inbox`,
    method: "POST",
    headers: [...new Headers(init.headers)],
    body: new TextEncoder().encode(init.body as string),
    receivedAt: NOW,
  };
  const outcome = await processInbox(
    t.env,
    inboxDeps(() => by.store ?? t.store, t.web.loader),
    request,
    "live",
  );
  return { status: outcome.status, reason: outcome.reason };
}

// An Add or Remove of `uri` given to the Store as the Worker hands it on, with `id`.
function stored(t: Setup, type: "Add" | "Remove", actor: TestActor, uri: string, id: string | null) {
  return storeReceive(t.store, actor.uri, { type, id, target: featuredOf(actor), object: { status: uri } });
}

describe("Mastodon's Add and Remove without an id (#1693)", () => {
  // AR-T1: Mastodon's own shape; the Worker's origin check of the id skips a null one (inbound.ts receiveInbound).
  it("features and unfeatures a hashtag, and pins and unpins a post", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob);
    await posted(t, bob, note);
    expect(await received(t, bob, idless("Add", bob, hashtag("Cats")))).toEqual({ status: 202, reason: "featured" });
    expect(await received(t, bob, idless("Add", bob, note.id))).toEqual({ status: 202, reason: "pinned" });
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Cats"]);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect(await received(t, bob, idless("Remove", bob, hashtag("cats")))).toEqual({
      status: 202,
      reason: "unfeatured",
    });
    expect(await received(t, bob, idless("Remove", bob, note.id))).toEqual({ status: 202, reason: "unpinned" });
    expect(await featuredTags(t, bobId)).toEqual([]);
    expect(await pinned(t, bobId, null)).toEqual([]);
  });

  // AR-T3 (ID-7): one pin and one hashtag, below MAX_REMOTE_PINS and MAX_FEATURED_TAGS, so no answer is the caps'.
  it("pins and features once at a repeated Add, and changes nothing at a repeated Remove", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    await posted(t, bob, note);
    const twice = async (activity: unknown) => [
      (await received(t, bob, activity)).reason,
      (await received(t, bob, activity)).reason,
    ];
    expect(await twice(idless("Add", bob, note.id))).toEqual(["pinned", "not-pinned"]);
    expect(await twice(idless("Add", bob, hashtag("Cats")))).toEqual(["featured", "not-featured"]);
    expect([await rows(t, "status_pins"), await rows(t, "featured_tags")]).toEqual([[{ n: 1 }], [{ n: 1 }]]);
    expect(await twice(idless("Remove", bob, note.id))).toEqual(["unpinned", "not-pinned"]);
    expect(await twice(idless("Remove", bob, hashtag("Cats")))).toEqual(["unfeatured", "not-featured"]);
    expect([await rows(t, "status_pins"), await rows(t, "featured_tags")]).toEqual([[{ n: 0 }], [{ n: 0 }]]);
  });

  // AR-T4: the exception is Add's and Remove's alone. Every other type Kopje reads (inbound.ts activityOf, each
  // spelling of LIKE_TYPES) parses with an id, so its refusal without one is the id's; an exempted type would read as
  // unsupported instead.
  it("refuses every other type it reads without an id as incomplete", async () => {
    const bob = `${MASTODON}/users/bob`;
    const local = `${LOCAL}/ap/o/1`;
    const note = { id: `${bob}/statuses/1`, type: "Note", attributedTo: bob, to: [PUBLIC], content: "<p>hi</p>" };
    const follow = { id: `${bob}#follows/1`, type: "Follow", actor: bob, object: ALICE_URI };
    const others = [
      { type: "Follow", object: ALICE_URI },
      { type: "Block", object: ALICE_URI },
      { type: "Accept", object: `${LOCAL}/follows/1` },
      { type: "Reject", object: `${LOCAL}/follows/1` },
      { type: "Undo", object: follow },
      { type: "Move", object: bob, target: `${OTHER}/users/bob` },
      { type: "QuoteRequest", object: local, instrument: note.id },
      { type: "Create", object: note },
      { type: "Update", object: note },
      { type: "Delete", object: note.id },
      { type: "Like", object: local },
      { type: "EmojiReact", object: local, content: "\u{1F44D}" },
      { type: "EmojiReaction", object: local, content: "\u{1F44D}" },
      { type: "Announce", object: note.id, to: [PUBLIC] },
      { type: "Flag", object: [ALICE_URI], content: "spam" },
    ];
    expect(others.map((other) => other.type)).toEqual(expect.arrayContaining([...LIKE_TYPES]));
    const parsed = (activity: unknown) => parseActivity(new TextEncoder().encode(JSON.stringify(activity)));
    for (const other of others) {
      const activity = { "@context": AS, actor: bob, ...other };
      expect(await parsed({ ...activity, id: `${bob}#${other.type}/1` }), other.type).toMatchObject({ ok: true });
      expect(await parsed(activity), other.type).toMatchObject({ ok: false, reason: "incomplete" });
    }
  });

  // AR-T5 (ID-6): a string id still needs the actor's origin, at the Worker before any Store call, and at the Store.
  // A Remove's pin is set up by an Add with an id.
  it.each([
    ["Add", false, "pinned"],
    ["Remove", true, "unpinned"],
  ] as const)(
    "refuses %s with an id of another origin, at the Worker and at the Store",
    async (type, held, applied) => {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      const bobId = await followed(t, bob);
      const note = mastodonNote(bob);
      await posted(t, bob, note);
      if (held) {
        expect(await t.post(bob, addOrRemove("Add", bob, note.id))).toBe(202);
      }
      const before = await pinned(t, bobId, null);
      expect(before).toEqual(held ? [note.id] : []);
      const foreign = { ...idless(type, bob, note.id), id: `${OTHER}/${type}/1` };
      const counted = countingStore(t.store);
      expect(await received(t, bob, foreign, { store: counted.stub })).toEqual({ status: 202, reason: "foreign-id" });
      expect(counted.calls).toEqual(["inboxGate"]);
      expect(await stored(t, type, bob, note.id, `${OTHER}/${type}/2`)).toMatchObject({
        applied: false,
        reason: "foreign-id",
      });
      expect(await pinned(t, bobId, null)).toEqual(before);
      // With an id of the actor's origin, the same activity applies.
      expect(await received(t, bob, { ...foreign, id: `${bob.uri}#${type}/1` })).toEqual({
        status: 202,
        reason: applied,
      });
    },
  );

  // AR-T6: Mastodon never reads the id; one of another origin inside an object is not read either. A Remove's pin and
  // hashtag are set up by Adds with an id.
  it.each([
    ["Add", false, ["pinned", "featured"]],
    ["Remove", true, ["unpinned", "unfeatured"]],
  ] as const)(
    "reads the id of %s as none when it is a number or an object, and applies it",
    async (type, held, reasons) => {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      const bobId = await followed(t, bob);
      const note = mastodonNote(bob);
      await posted(t, bob, note);
      for (const object of held ? [note.id, hashtag("Cats")] : []) {
        expect(await t.post(bob, addOrRemove("Add", bob, object))).toBe(202);
      }
      const answers = [
        await received(t, bob, { ...idless(type, bob, note.id), id: 42 }),
        await received(t, bob, { ...idless(type, bob, hashtag("Cats")), id: { id: `${OTHER}/${type}/1` } }),
      ];
      expect(answers).toEqual(reasons.map((reason) => ({ status: 202, reason })));
      expect(await pinned(t, bobId, null)).toEqual(held ? [] : [note.id]);
      expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(held ? [] : ["Cats"]);
    },
  );

  // AR-T8: the Store's own origin check of the id (inbox.ts receive) skips a null one.
  it("pins from an Add without an id given to the Store directly", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob);
    await posted(t, bob, note);
    expect(await stored(t, "Add", bob, note.id, null)).toMatchObject({ applied: true, reason: "pinned" });
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
  });

  // The maintenance spool and the Queue's replay of it (OPS-1), which runs the same inbox path as a live request.
  it("pins from an Add without an id spooled in maintenance and replayed from the Queue", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob);
    await posted(t, bob, note);
    const held = harness(t.store, { MAINTENANCE: "full" }, BUILD, { keygen: fixtureKeyGen, loader: t.web.loader });
    const response = await held.request("/inbox", await signedInit(bob, "/inbox", idless("Add", bob, note.id)));
    expect(response.status).toBe(202);
    expect(held.queue.pending.map((message) => (message.body as SpoolMessage).kind)).toEqual(["spool"]);
    expect(await rows(t, "status_pins")).toEqual([{ n: 0 }]);
    const env = { ...held.env, MAINTENANCE: "off" } as Env;
    await held.queue.deliver((batch) => handleQueue(batch, env, deps(t)));
    expect(held.queue.retries).toBe(0);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
  });

  // AR-T9 (ID-1, R38): as any Add there. A relay applies a Delete only; a domain block admits cleanups only.
  it("ignores one relayed by another signer, or from an actor a domain block covers", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob);
    const note = mastodonNote(bob);
    await posted(t, bob, note);
    const add = idless("Add", bob, note.id);
    expect(await received(t, bob, add, { signer: carol })).toEqual({ status: 202, reason: "relay-not-applied" });
    await blockDomain(t.store, new URL(MASTODON).host);
    expect(await received(t, bob, add)).toEqual({ status: 202, reason: "domain-blocked" });
    expect(await rows(t, "status_pins")).toEqual([{ n: 0 }]);
  });
});

describe("a remote account’s purge", () => {
  it("removes its pins, featured hashtags and waiting sync with it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, note.id))).toBe(202);
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("Cats")))).toBe(202);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 1 }]);
    const deleted = { "@context": AS, id: `${bob.uri}#delete`, type: "Delete", actor: bob.uri, object: bob.uri };
    expect(await t.post(bob, deleted)).toBe(202);
    const deps = inboxDeps(() => t.store, t.web.loader);
    for (let round = 0; round < 5; round++) {
      await runStoreJobs(t.store, BUILD, { now: NOW });
    }
    expect(await sql(t.store, "SELECT id FROM accounts WHERE id = ?", bobId)).toEqual([]);
    for (const table of ["status_pins", "featured_tags", "collection_syncs"]) {
      expect([table, await rows(t, table)]).toEqual([table, [{ n: 0 }]]);
    }
    // Nothing is left for a round to read.
    expect(await syncCollections(t.env, deps)).toBe(false);
  });
});

describe("reading a remote account’s collections", () => {
  // Bob's featured and featuredTags collections as Mastodon 4.5 serves them.
  function servedCollections(t: Setup, bob: TestActor, items: unknown[], tags: unknown[]) {
    t.web.serve(featuredOf(bob), {
      "@context": AS,
      id: featuredOf(bob),
      type: "OrderedCollection",
      totalItems: items.length,
      orderedItems: items,
    });
    t.web.serve(`${bob.uri}/collections/tags`, {
      "@context": AS,
      id: `${bob.uri}/collections/tags`,
      type: "Collection",
      totalItems: tags.length,
      items: tags,
    });
  }

  it("learns pins, featured hashtags and hide_collections when it stores the account, and applies them", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const mallory = await mastodonActor(t.web, "mallory", { key: 2 });
    const stored = mastodonNote(bob);
    const fetched = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    const mallorys = mastodonNote(mallory);
    t.web.serve(fetched.id, { "@context": AS, ...fetched });
    t.web.serve(mallorys.id, { "@context": AS, ...mallorys });
    servedCollections(
      t,
      bob,
      [stored.id, fetched, mallorys.id, `${OTHER}/users/bob/statuses/1`, { type: "Hashtag", name: "#x" }],
      [hashtag("Cats"), hashtag("Dogs"), { type: "Note", name: "#Birds" }, hashtag("not valid!")],
    );
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1, false));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 1, true));

    // Storing bob's document (his Follow of dave) asks for a sync, and the inbox asks the Queue for a round.
    const bobId = await followed(t, bob);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 1 }]);
    expect(t.queue.pending.map((m) => m.body)).toContainEqual({ kind: "inbound-jobs" });
    await posted(t, bob, stored);
    await sync(t);

    // The collection's order is the profile's; mallory's status and one on another host are not bob's pins.
    expect(await pinned(t, bobId, "alice")).toEqual([stored.id, fetched.id]);
    expect(await pinned(t, bobId, "dave")).toEqual([stored.id]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Cats", "Dogs"]);
    // Fetched as alice, bob's local follower (FetchFeaturedCollectionService#local_follower).
    expect(t.web.signers[t.web.fetched.indexOf(fetched.id)]).toBe(`${ALICE_URI}#main-key`);

    // His followers collection shows no items: he hides his network, from everyone but himself.
    const account = await t.api<Account>(`/api/v1/accounts/${bobId}`, "dave");
    expect(account.body.hide_collections).toBe(true);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/following`, "dave")).body).toEqual([]);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/followers`, "dave")).body).toEqual([]);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/followers`, null)).body).toEqual([]);

    // He shows it again, unpins, and features other hashtags: the next sync follows.
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1, true));
    servedCollections(t, bob, [fetched.id], [hashtag("dogs"), hashtag("Birds")]);
    const updated = { "@context": AS, id: `${bob.uri}#updates/${nextId()}`, type: "Update", actor: bob.uri };
    expect(await t.post(bob, { ...updated, object: bob.document })).toBe(202);
    await sync(t);
    expect(await pinned(t, bobId, "alice")).toEqual([fetched.id]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["dogs", "Birds"]);
    expect((await t.api<Account>(`/api/v1/accounts/${bobId}`, "dave")).body.hide_collections).toBe(false);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/followers`, "dave")).body.map((a) => a.id)).toEqual([
      ALICE,
    ]);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/following`, null)).body.map((a) => a.id)).toEqual([DAVE]);
  });

  it("reads the collections again when the actor names others while a round reads the old ones", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const old = mastodonNote(bob);
    const fresh = mastodonNote(bob);
    servedCollections(t, bob, [old.id], [hashtag("Old")]);
    const featured2 = `${bob.uri}/collections/featured2`;
    t.web.serve(featured2, { "@context": AS, id: featured2, type: "OrderedCollection", orderedItems: [fresh.id] });
    const bobId = await followed(t, bob);
    await posted(t, bob, old);
    await posted(t, bob, fresh);
    // When the round asks for the old featured collection, bob's Update naming featured2 arrives first.
    let updated = false;
    const intercepted = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new Request(input, init).url;
      if (url === featuredOf(bob) && !updated) {
        updated = true;
        t.web.serve(bob.uri, { ...bob.document, featured: featured2 });
        const update = { "@context": AS, id: `${bob.uri}#updates/${nextId()}`, type: "Update", actor: bob.uri };
        expect(await t.post(bob, { ...update, object: { ...bob.document, featured: featured2 } })).toBe(202);
      }
      return t.web.fetch(input, init);
    }) as typeof fetch;
    await sync(t, { ...t.web.loader, fetch: intercepted });
    expect(updated).toBe(true);
    expect(await pinned(t, bobId, null)).toEqual([fresh.id]);
  });

  it("continues a sync the fetch budget cut short in later rounds, until every pin is fetched", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // Four collections, then more pinned statuses Kopje does not have than the budgets of one call's rounds fetch.
    const notes = Array.from({ length: MAX_REMOTE_PINS }, () => mastodonNote(bob));
    expect(notes.length).toBeGreaterThan(COLLECTION_SYNCS_PER_ROUND * (REQUEST_MAX_FETCHES - 4));
    for (const note of notes) {
      t.web.serve(note.id, { "@context": AS, ...note });
    }
    servedCollections(
      t,
      bob,
      notes.map((note) => note.id),
      [hashtag("Cats")],
    );
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1, true));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 1, true));
    const bobId = await followed(t, bob);
    // A call's rounds fetch what their budgets allow and say another is due.
    expect(await syncCollections(t.env, deps(t))).toBe(true);
    expect((await pinned(t, bobId, null)).length).toBeLessThan(notes.length);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual(notes.map((note) => note.id));
  });

  it("shows the collection’s order across pins it had, pins it stores, and pins it fetches later", async () => {
    const clock = { now: NOW };
    const t = await setup(clock);
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const [old, unknown, stored] = [mastodonNote(bob), mastodonNote(bob), mastodonNote(bob)];
    await posted(t, bob, old);
    await posted(t, bob, stored);
    expect(await t.post(bob, addOrRemove("Add", bob, old.id))).toBe(202);
    t.web.serve(unknown.id, { "@context": AS, ...unknown });
    // An hour later the collection lists the old pin first, then one Kopje fetches later, then a stored one.
    clock.now += 3_600_000;
    servedCollections(t, bob, [old.id, unknown.id, stored.id], []);
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0) ON CONFLICT DO NOTHING", bobId);
    await sync(t, t.web.loader, clock.now);
    expect(await pinned(t, bobId, null)).toEqual([old.id, unknown.id, stored.id]);
  });

  it("counts pending pins toward MAX_REMOTE_PINS, and an Add of a pending status takes its slot", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const stored = Array.from({ length: MAX_REMOTE_PINS - 2 }, () => mastodonNote(bob));
    const [extra, unknown, added] = [mastodonNote(bob), mastodonNote(bob), mastodonNote(bob)];
    for (const note of [...stored, extra]) {
      await posted(t, bob, note);
    }
    t.web.serve(unknown.id, { "@context": AS, ...unknown });
    t.web.serve(added.id, { "@context": AS, ...added });
    // 18 stored and 2 pending: every slot is taken once the read ends (the 18 refresh rows hold none).
    servedCollections(t, bob, [...stored.map((note) => note.id), unknown.id, added.id], []);
    const kinds = () =>
      sql(t.store, "SELECT refresh, count(*) AS n FROM collection_pins_pending GROUP BY refresh ORDER BY refresh");
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      expect(await kinds()).toEqual([
        { refresh: 0, n: 2 },
        { refresh: 1, n: MAX_REMOTE_PINS - 2 },
      ]);
      // Another stored status finds no slot; the Add of a pending one converts its slot (and is fetched for it).
      expect(await t.post(bob, addOrRemove("Add", bob, extra.id))).toBe(202);
      expect(await t.post(bob, addOrRemove("Add", bob, added.id))).toBe(202);
      expect(await kinds()).toEqual([
        { refresh: 0, n: 1 },
        { refresh: 1, n: MAX_REMOTE_PINS - 2 },
      ]);
    });
    const hooked = { ...deps(t), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, hooked)); round++) {
      // Until no sync is due.
    }
    const shown = await pinned(t, bobId, null);
    expect(shown).toHaveLength(MAX_REMOTE_PINS);
    expect(shown).toContain(unknown.id);
    expect(shown).toContain(added.id);
    expect(shown).not.toContain(extra.id);
  });

  it("pins no pending status the actor removed before it was fetched, or while it was", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const [before, during] = [mastodonNote(bob), mastodonNote(bob)];
    servedCollections(t, bob, [before.id, during.id], []);
    const bobId = await followed(t, bob);
    // Bob removes `before` once the read left both pending, and `during` while its fetch is answered.
    t.web.serve(before.id, { "@context": AS, ...before });
    t.web.serve(during.id, { "@context": AS, ...during });
    const removing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).url === during.id) {
        expect(await t.post(bob, addOrRemove("Remove", bob, during.id))).toBe(202);
      }
      return t.web.fetch(input, init);
    }) as typeof fetch;
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      expect(await rows(t, "collection_pins_pending")).toEqual([{ n: 2 }]);
      expect(await t.post(bob, addOrRemove("Remove", bob, before.id))).toBe(202);
    });
    const hooked = { ...deps(t, { ...t.web.loader, fetch: removing }), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, hooked)); round++) {
      // Until no sync is due.
    }
    expect(t.web.fetched).toContain(during.id);
    expect(await pinned(t, bobId, null)).toEqual([]);
    expect(await rows(t, "collection_pins_pending")).toEqual([{ n: 0 }]);
  });

  it("drops pending statuses that cannot be used, and reaches those after them", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // More statuses that answer 404 than a round's budget, then ones that can be fetched.
    const gone = Array.from({ length: REQUEST_MAX_FETCHES }, (_, i) => `${bob.uri}/statuses/gone${i}`);
    const notes = Array.from({ length: 3 }, () => mastodonNote(bob));
    for (const note of notes) {
      t.web.serve(note.id, { "@context": AS, ...note });
    }
    servedCollections(t, bob, [...gone, ...notes.map((note) => note.id)], []);
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual(notes.map((note) => note.id));
    expect(await rows(t, "collection_pins_pending")).toEqual([{ n: 0 }]);
    // Each one that answered 404 was asked for once.
    expect(gone.map((uri) => t.web.fetched.filter((u) => u === uri).length)).toEqual(gone.map(() => 1));
  });

  // The largest read: public network collections, a featured root with a first page, and a featuredTags root with
  // MAX_FEATURED_TAG_PAGES pages, each naming a next one; and one pinned status Kopje does not have. The documents
  // `redirected` names answer with a same-origin redirect to where they are served.
  function largestRead(t: Setup, bob: TestActor, redirected: (url: string) => boolean) {
    const serve = (url: string, body: Record<string, unknown>) => {
      if (redirected(url)) {
        t.web.redirect(url, `${url}#moved`.replace("#moved", url.includes("?") ? "&moved" : "?moved"));
        t.web.serve(url.includes("?") ? `${url}&moved` : `${url}?moved`, body);
      } else {
        t.web.serve(url, body);
      }
    };
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    const featured = featuredOf(bob);
    serve(featured, { "@context": AS, id: featured, type: "OrderedCollection", first: `${featured}?page=1` });
    serve(`${featured}?page=1`, {
      "@context": AS,
      id: `${featured}?page=1`,
      type: "OrderedCollectionPage",
      orderedItems: [note.id],
    });
    const tags = `${bob.uri}/collections/tags`;
    const pageUrl = (n: number) => `${tags}?page=${n}`;
    serve(tags, { "@context": AS, id: tags, type: "OrderedCollection", first: pageUrl(1) });
    for (let n = 1; n <= MAX_FEATURED_TAG_PAGES + 1; n++) {
      serve(pageUrl(n), {
        "@context": AS,
        id: pageUrl(n),
        type: "OrderedCollectionPage",
        next: pageUrl(n + 1),
        orderedItems: [hashtag(`page${n}`)],
      });
    }
    serve(`${bob.uri}/followers`, counted(bob, "followers", 1, true));
    serve(`${bob.uri}/following`, counted(bob, "following", 1, true));
    return { note, tags };
  }

  it("reads the largest healthy collections through, a part at a time, and reaches the pinned statuses after", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // One redirect makes the whole read cost more than a round's budget (2 + 2 + 1 + the pages, and the hop).
    const { note } = largestRead(t, bob, (url) => url === `${bob.uri}/collections/tags`);
    expect(2 + 2 + 1 + MAX_FEATURED_TAG_PAGES + 1).toBeGreaterThan(REQUEST_MAX_FETCHES);
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect((await featuredTags(t, bobId)).length).toBe(MAX_FEATURED_TAG_PAGES);
    expect((await t.api<Account>(`/api/v1/accounts/${bobId}`, null)).body.hide_collections).toBe(false);
    // A part read through is not read again: the featured and network collections were asked for once (the
    // featuredTags collection, cut short by the budget in the first round, again in the next).
    for (const url of [featuredOf(bob), `${bob.uri}/followers`, `${bob.uri}/following`]) {
      expect([url, t.web.fetched.filter((fetched) => fetched === url).length]).toEqual([url, 1]);
    }
  });

  it("fetches the pending statuses even when a part of the read never completes", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    servedCollections(t, bob, [note.id], []);
    t.web.fail(`${bob.uri}/collections/tags`, 503);
    const bobId = await followed(t, bob);
    for (let round = 0; round <= MAX_SYNC_ATTEMPTS + 1; round++) {
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, deps(t));
    }
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
  });

  it("starts a round with another unread part after one without progress, so a failing part starves none", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // The network collections redirect once each, and the following one then fails (four fetches each round, read
    // never); the featuredTags collection is the largest, each document redirected once (the whole budget).
    largestRead(
      t,
      bob,
      (url) =>
        url.startsWith(`${bob.uri}/collections/tags`) || url.endsWith("/followers") || url.endsWith("/following"),
    );
    t.web.fail(`${bob.uri}/following?moved`, 503);
    const bobId = await followed(t, bob);
    for (let round = 0; round <= MAX_SYNC_ATTEMPTS + 1; round++) {
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, deps(t));
    }
    expect((await featuredTags(t, bobId)).length).toBe(MAX_FEATURED_TAG_PAGES);
  });

  it("reads each part through even with a redirect on every one of its documents", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    expect(Math.max(...Object.values(PART_DOCUMENTS)) * 2).toBeLessThanOrEqual(REQUEST_MAX_FETCHES);
    const { note } = largestRead(t, bob, (url) => url.startsWith(bob.uri) && !url.includes("/statuses/"));
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect((await featuredTags(t, bobId)).length).toBe(MAX_FEATURED_TAG_PAGES);
    expect((await t.api<Account>(`/api/v1/accounts/${bobId}`, null)).body.hide_collections).toBe(false);
  });

  it("keeps the first MAX_REMOTE_PINS items and MAX_FEATURED_TAGS hashtags of an oversized collection", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const notes = Array.from({ length: MAX_REMOTE_PINS + 10 }, () => mastodonNote(bob, { to: [PUBLIC] }));
    servedCollections(
      t,
      bob,
      notes.map((note) => note.id),
      Array.from({ length: MAX_FEATURED_TAGS + 10 }, (_, i) => hashtag(`tag${i}`)),
    );
    const bobId = await followed(t, bob);
    for (const note of notes) {
      await posted(t, bob, note);
    }
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual(notes.slice(0, MAX_REMOTE_PINS).map((note) => note.id));
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(
      Array.from({ length: MAX_FEATURED_TAGS }, (_, i) => `tag${i}`),
    );
  });

  it("skips a featured hashtag past the list bound, from the collection and from an Add, and never respells to one", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const names = async () => (await featuredTags(t, bobId)).map((tag) => tag.name);
    const plain = "b".repeat(200);
    servedCollections(t, bob, [], [hashtag("Cats"), hashtag("a".repeat(257)), hashtag(plain)]);
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await names()).toEqual(["Cats", plain]);
    // An Add past the bound is skipped (no error: ingestion answers 202 and features nothing).
    expect(await t.post(bob, addOrRemove("Add", bob, hashtag("c".repeat(257))))).toBe(202);
    expect(await names()).toEqual(["Cats", plain]);
    // The collection respells the 200-letter one with a combining mark on each letter: its name is the same, but its
    // spelling of 400 code points is past the bound, so it is not listed, and the row goes rather than take it.
    servedCollections(t, bob, [], [hashtag("Cats"), hashtag("b\u0301".repeat(200))]);
    const updated = { "@context": AS, id: `${bob.uri}#updates/${nextId()}`, type: "Update", actor: bob.uri };
    expect(await t.post(bob, { ...updated, object: bob.document })).toBe(202);
    await sync(t);
    expect(await names()).toEqual(["Cats"]);
    expect(await sql(t.store, "SELECT display_name FROM featured_tags")).toEqual([{ display_name: "Cats" }]);
  });

  it("looks at the first MAX_REMOTE_PINS items of the featured collection only, whatever they are", async () => {
    const t = await setup();
    // No featuredTags collection: the featured collection's Hashtags are its featured hashtags.
    const bob = await mastodonActor(t.web, "bob", { extra: { featuredTags: null } });
    const own = mastodonNote(bob);
    const late = mastodonNote(bob);
    t.web.serve(late.id, { "@context": AS, ...late });
    const foreign = Array.from({ length: MAX_REMOTE_PINS - 2 }, (_, i) => `${OTHER}/users/bob/statuses/${i}`);
    servedCollections(t, bob, [hashtag("Early"), ...foreign, own.id, late.id, hashtag("Late")], []);
    const bobId = await followed(t, bob);
    await posted(t, bob, own);
    await sync(t);
    // The 20th item is pinned; the 21st is not, nor fetched, and the hashtag after it is not featured.
    expect(await pinned(t, bobId, null)).toEqual([own.id]);
    expect(t.web.fetched).not.toContain(late.id);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Early"]);
  });

  it("reads at most MAX_FEATURED_TAG_PAGES pages of the featuredTags collection, and never asks for the next", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    servedCollections(t, bob, [], []);
    const tags = `${bob.uri}/collections/tags`;
    const pageUrl = (n: number) => `${tags}?page=${n}`;
    t.web.serve(tags, { "@context": AS, id: tags, type: "OrderedCollection", first: pageUrl(1) });
    for (let n = 1; n <= MAX_FEATURED_TAG_PAGES + 1; n++) {
      t.web.serve(pageUrl(n), {
        "@context": AS,
        id: pageUrl(n),
        type: "OrderedCollectionPage",
        next: pageUrl(n + 1),
        orderedItems: [hashtag(`page${n}`)],
      });
    }
    const bobId = await followed(t, bob);
    await sync(t);
    expect(t.web.fetched).not.toContain(pageUrl(MAX_FEATURED_TAG_PAGES + 1));
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(
      Array.from({ length: MAX_FEATURED_TAG_PAGES }, (_, i) => `page${i + 1}`),
    );
  });

  it("leaves what it learned as it was when a collection cannot be read for now, unless the other one hides", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob);
    servedCollections(t, bob, [note.id], [hashtag("Cats")]);
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1, true));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 1, true));
    const bobId = await followed(t, bob);
    await posted(t, bob, note);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);

    t.web.fail(featuredOf(bob), 503);
    t.web.fail(`${bob.uri}/collections/tags`, 503);
    t.web.fail(`${bob.uri}/following`, 503);
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0)", bobId);
    expect(await syncCollections(t.env, deps(t))).toBe(false);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Cats"]);
    expect((await t.api<Account>(`/api/v1/accounts/${bobId}`, null)).body.hide_collections).toBe(false);
    // The sync waits to be tried again later; a round that did nothing counts toward MAX_SYNC_ATTEMPTS.
    expect(await sql(t.store, "SELECT due_at, attempts FROM collection_syncs")).toEqual([
      { due_at: NOW + SYNC_RETRY_MS, attempts: 1 },
    ]);

    // The following collection still times out, but the followers collection now hides its items: hidden.
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1, false));
    await sql(t.store, "UPDATE collection_syncs SET due_at = 0");
    await syncCollections(t.env, deps(t));
    expect((await t.api<Account>(`/api/v1/accounts/${bobId}`, null)).body.hide_collections).toBe(true);
    expect((await t.api<Account[]>(`/api/v1/accounts/${bobId}/followers`, null)).body).toEqual([]);
  });
});

// Mastodon's FetchFeaturedCollectionService fetches every status the featured collection lists on the account's host
// at every sync, with FetchRemoteStatusService and expected_actor_uri (v4.7.5 fetch_featured_collection_service.rb:27-41,
// fetch_remote_status_service.rb:38-48): one Kopje stores is applied as the account's own Update, another author's is
// left as stored, and a 404 at its own URI, without a redirect, removes a public or unlisted one, whoever's
// (fetch_remote_status_service.rb:86-98). The rows of a sync's read: a pending row for a status Kopje does not store, a
// refresh row for one it does (migration 0101_pin_refresh).
describe("a sync's fetch of every listed status", () => {
  const EDITED_AT = "2026-10-11T18:00:00Z";

  // Bob's featured collection listing `items`, and an empty featuredTags collection.
  function listing(t: Setup, bob: TestActor, items: unknown[]) {
    t.web.serve(featuredOf(bob), {
      "@context": AS,
      id: featuredOf(bob),
      type: "OrderedCollection",
      orderedItems: items,
    });
    const tags = `${bob.uri}/collections/tags`;
    t.web.serve(tags, { "@context": AS, id: tags, type: "Collection", items: [] });
  }

  // `note` as its server serves it after an edit to `content`.
  function editedServed(t: Setup, note: Note, content: string) {
    const html = `<p>${content}</p>`;
    t.web.serve(note.id, { "@context": AS, ...note, content: html, contentMap: { en: html }, updated: EDITED_AT });
  }

  // A sync asked for again (a later store of the account's document), run until none is due.
  async function resync(t: Setup, accountId: string, loader = t.web.loader) {
    await sql(
      t.store,
      "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0) ON CONFLICT DO NOTHING",
      accountId,
    );
    await sync(t, loader);
  }

  const contentOf = async (t: Setup, uri: string) => (await statusRow(t.store, uri))?.content;

  const removal = async (t: Setup, uri: string) =>
    (
      await sql<{ withdrawn: number; visibility: string; job: number }>(
        t.store,
        `SELECT s.withdrawn, s.visibility,
					EXISTS (SELECT 1 FROM inbound_jobs j WHERE j.kind = 'delete' AND j.key = s.id AND j.done_at IS NULL) AS job
				FROM statuses s WHERE s.uri = ?`,
        uri,
      )
    )[0];

  const KEPT = { withdrawn: 0, job: 0 };
  const REMOVING = { withdrawn: 1, visibility: "direct", job: 1 };

  async function jobs(t: Setup) {
    for (let round = 0; round < 10 && (await runStoreJobs(t.store, BUILD, { now: NOW })).pending; round++) {
      // Until no batch is left.
    }
  }

  it("updates a stored pin whose server serves a newer version", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const pin = mastodonNote(bob);
    listing(t, bob, [pin.id]);
    const bobId = await followed(t, bob);
    await posted(t, bob, pin);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([pin.id]);
    expect(await contentOf(t, pin.id)).not.toContain("edited");

    editedServed(t, pin, "edited");
    await resync(t, bobId);
    expect(await pinned(t, bobId, null)).toEqual([pin.id]);
    expect(await statusRow(t.store, pin.id)).toMatchObject({ content: "<p>edited</p>" });
    expect((await statusRow(t.store, pin.id))?.edited_at).not.toBeNull();
  });

  it("fetches and updates the account's listed direct status without pinning it, and asks no other origin", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const direct = mastodonNote(bob, {
      to: [ALICE_URI],
      cc: [],
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
    });
    const foreign = `${OTHER}/users/bob/statuses/9`;
    listing(t, bob, [direct.id, foreign]);
    const bobId = await followed(t, bob);
    await posted(t, bob, direct);
    expect(await statusRow(t.store, direct.id)).toMatchObject({ visibility: "direct" });
    editedServed(t, direct, "edited");
    await sync(t);
    expect(t.web.fetched).toContain(direct.id);
    expect(t.web.fetched).not.toContain(foreign);
    expect(await statusRow(t.store, direct.id)).toMatchObject({ content: "<p>edited</p>", visibility: "direct" });
    expect(await pinned(t, bobId, "alice")).toEqual([]);
  });

  it("fetches another author's listed status on the origin and leaves it as stored, updating the account's own", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const mallory = await mastodonActor(t.web, "mallory", { key: 2 });
    const [theirs, own] = [mastodonNote(mallory), mastodonNote(bob)];
    listing(t, bob, [theirs.id, own.id]);
    const bobId = await followed(t, bob);
    await followed(t, mallory);
    await posted(t, mallory, theirs);
    await posted(t, bob, own);
    editedServed(t, theirs, "edited by mallory");
    editedServed(t, own, "edited by bob");
    await sync(t);
    // Both were fetched (the branch ran for each); only bob's own is applied, and only it is pinned.
    expect(t.web.fetched).toEqual(expect.arrayContaining([theirs.id, own.id]));
    expect(await contentOf(t, theirs.id)).not.toContain("edited");
    expect(await contentOf(t, own.id)).toBe("<p>edited by bob</p>");
    expect(await pinned(t, bobId, null)).toEqual([own.id]);
  });

  it("removes a pinned status gone at its URI (hidden at once, its delete job due, its pin gone), stored again by a later Create", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const pin = mastodonNote(bob);
    listing(t, bob, [pin.id]);
    const bobId = await followed(t, bob);
    await posted(t, bob, pin);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([pin.id]);
    const id = (await statusRow(t.store, pin.id))!.id;

    t.web.fail(pin.id, 404);
    await sql(
      t.store,
      "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)",
      ALICE,
    );
    const captures = () =>
      sql(
        t.store,
        `SELECT e.subject, v.account_id FROM stream_events e JOIN stream_delete_viewers v ON v.event_id = e.id
				WHERE e.kind = 'delete' ORDER BY e.id, v.account_id`,
      );
    const again = () => sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0)", bobId);
    await again();
    const at = deps(t);
    // The read's round, then the fetch's, which answers that the removal's batches are due.
    expect(await syncCollections(t.env, at)).toBe(true);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
    expect(await removal(t, pin.id)).toMatchObject(REMOVING);
    expect(await pinned(t, bobId, null)).toEqual([]);
    expect((await t.api(`/api/v1/statuses/${id}`, "alice")).status).toBe(404);
    // No retraction is recorded (Mastodon's RemoveStatusService keeps no tombstone).
    expect(await rows(t, "inbound_retractions")).toEqual([{ n: 0 }]);
    // Its follower listening is sent the delete (R32), once: a second sync's 404 while the removal runs captures
    // nothing more.
    expect(await captures()).toEqual([{ subject: id, account_id: ALICE }]);
    await again();
    await syncCollections(t.env, deps(t));
    expect(await captures()).toEqual([{ subject: id, account_id: ALICE }]);
    await jobs(t);
    expect(await statusRow(t.store, pin.id)).toBeUndefined();

    // Once the removal ended, a Create of the same status stores it again.
    expect(await t.post(bob, create(bob, pin))).toBe(202);
    expect(await removal(t, pin.id)).toMatchObject(KEPT);
  });

  // The removal a pin completion started commits with it; the round's next claim throws (keptOnThrow).
  it("keeps the removal a pin completion started when the next claim throws", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const pin = mastodonNote(bob);
    listing(t, bob, [pin.id]);
    const bobId = await followed(t, bob);
    await posted(t, bob, pin);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([pin.id]);
    t.web.fail(pin.id, 404);
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0)", bobId);
    // A round that reads the collections and dies at its next claim, so the next round's first claim is the pin fetch
    // phase and a claim follows its completion (COLLECTION_SYNCS_PER_ROUND).
    let claims = 0;
    const dying = new Proxy(t.store, {
      get(target, key) {
        if (key === "claimCollectionSync" && ++claims === 2) {
          return () => Promise.reject(new Error("test: the round dies"));
        }
        return Reflect.get(target, key) as unknown;
      },
    });
    await expect(syncCollections(t.env, deps(t, t.web.loader, dying))).rejects.toThrow("the round dies");
    expect(await pinned(t, bobId, null)).toEqual([pin.id]);
    await keptOnThrow(t, "completePinFetches", "claimCollectionSync");
    expect(await removal(t, pin.id)).toMatchObject(REMOVING);
  });

  it.each([
    ["a public status: removed", "public", REMOVING],
    ["a followers-only status: kept", "private", { ...KEPT, visibility: "private" }],
    ["a boost whose id is the uri: kept", "boost", KEPT],
    ["a status its server serves: updated and pinned", "served", { ...KEPT, visibility: "public" }],
  ] as const)("judges a pending row by the row stored when its fetch completes: %s", async (_name, kind, expected) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const p = kind === "private" ? mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] }) : mastodonNote(bob, {});
    const boosted = mastodonNote(bob);
    listing(t, bob, [p.id]);
    if (kind === "served") {
      editedServed(t, p, "edited");
    }
    const bobId = await followed(t, bob);
    await posted(t, bob, boosted);
    // Phase 1 commits with P pending; P's delayed Create (or a boost under P's uri) arrives before phase 2's fetch.
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      expect(await sql(t.store, "SELECT uri, refresh FROM collection_pins_pending WHERE uri = ?", p.id)).toEqual([
        { uri: p.id, refresh: 0 },
      ]);
      const delivered =
        kind === "boost"
          ? {
              "@context": AS,
              id: p.id,
              type: "Announce",
              actor: bob.uri,
              published: p.published,
              to: [PUBLIC],
              cc: [`${bob.uri}/followers`],
              object: boosted.id,
            }
          : create(bob, p);
      expect(await t.post(bob, delivered)).toBe(202);
      expect(await removal(t, p.id)).toMatchObject(KEPT);
    });
    const hooked = { ...deps(t), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, hooked)); round++) {
      // Until no sync is due.
    }
    expect(t.web.fetched).toContain(p.id);
    expect(await removal(t, p.id)).toMatchObject(expected);
    expect(await pinned(t, bobId, null)).toEqual(kind === "served" ? [p.id] : []);
    if (kind === "served") {
      expect(await contentOf(t, p.id)).toBe("<p>edited</p>");
    }
  });

  it("removes a listed public status gone at its own URI, whoever's, and keeps a 410, a redirected 404 and a followers-only one", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const mallory = await mastodonActor(t.web, "mallory", { key: 2 });
    const gone = mastodonNote(bob);
    const gone410 = mastodonNote(bob);
    const redirected = mastodonNote(bob);
    const followersOnly = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    const theirs = mastodonNote(mallory);
    const listed = [gone, gone410, redirected, followersOnly, theirs];
    listing(
      t,
      bob,
      listed.map((note) => note.id),
    );
    const bobId = await followed(t, bob);
    await followed(t, mallory);
    for (const note of listed) {
      await posted(t, note === theirs ? mallory : bob, note);
    }
    t.web.fail(gone.id, 404);
    t.web.fail(gone410.id, 410);
    t.web.redirect(redirected.id, `${MASTODON}/gone`);
    t.web.fail(followersOnly.id, 404);
    t.web.fail(theirs.id, 404);
    await sync(t);
    // Each was asked for at its URI (the redirected one's 404 came from /gone).
    expect(t.web.fetched).toEqual(expect.arrayContaining([...listed.map((note) => note.id), `${MASTODON}/gone`]));
    expect(await removal(t, gone.id)).toMatchObject(REMOVING);
    expect(await removal(t, theirs.id)).toMatchObject(REMOVING);
    expect(await removal(t, gone410.id)).toMatchObject({ ...KEPT, visibility: "public" });
    expect(await removal(t, redirected.id)).toMatchObject({ ...KEPT, visibility: "public" });
    expect(await removal(t, followersOnly.id)).toMatchObject({ ...KEPT, visibility: "private" });
    expect(await pinned(t, bobId, null)).toEqual([gone410.id, redirected.id]);
    expect(await rows(t, "collection_pins_pending")).toEqual([{ n: 0 }]);
  });

  it("changes nothing for a row unpinRemote deleted between the claim and the fetch's end, 200 or 404", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const [kept, gone] = [mastodonNote(bob), mastodonNote(bob)];
    listing(t, bob, [kept.id, gone.id]);
    const bobId = await followed(t, bob);
    await posted(t, bob, kept);
    await posted(t, bob, gone);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([kept.id, gone.id]);

    // The next sync's fetches: `kept` answers a newer version and `gone` 404; bob removes both pins while the first is
    // fetched, after the round claimed their rows.
    editedServed(t, kept, "edited");
    t.web.fail(gone.id, 404);
    let removed = false;
    const removing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).url === kept.id && !removed) {
        removed = true;
        expect(await t.post(bob, addOrRemove("Remove", bob, kept.id))).toBe(202);
        expect(await t.post(bob, addOrRemove("Remove", bob, gone.id))).toBe(202);
        expect(await rows(t, "collection_pins_pending")).toEqual([{ n: 0 }]);
      }
      return t.web.fetch(input, init);
    }) as typeof fetch;
    await resync(t, bobId, { ...t.web.loader, fetch: removing });
    expect(removed).toBe(true);
    expect(t.web.fetched.filter((url) => url === gone.id)).toHaveLength(2);
    expect(await contentOf(t, kept.id)).not.toContain("edited");
    expect(await removal(t, gone.id)).toMatchObject({ ...KEPT, visibility: "public" });
    expect(await pinned(t, bobId, null)).toEqual([]);
  });

  it("holds no pin slot with a refresh row: an Add of a new status is admitted beside 10 listed pins", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const pins = Array.from({ length: 10 }, () => mastodonNote(bob));
    const added = mastodonNote(bob);
    listing(
      t,
      bob,
      pins.map((note) => note.id),
    );
    const bobId = await followed(t, bob);
    for (const note of [...pins, added]) {
      await posted(t, bob, note);
    }
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      expect(await sql(t.store, "SELECT count(*) AS n FROM collection_pins_pending WHERE refresh = 1")).toEqual([
        { n: pins.length },
      ]);
      expect(await t.post(bob, addOrRemove("Add", bob, added.id))).toBe(202);
    });
    const hooked = { ...deps(t), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, hooked)); round++) {
      // Until no sync is due.
    }
    expect(await pinned(t, bobId, null)).toContain(added.id);
    expect(await pinned(t, bobId, null)).toHaveLength(pins.length + 1);
  });

  it("holds no pin slot with MAX_REMOTE_PINS refresh rows: 10 pins and 10 direct statuses listed admit an Add", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const pins = Array.from({ length: MAX_REMOTE_PINS / 2 }, () => mastodonNote(bob));
    const directs = Array.from({ length: MAX_REMOTE_PINS / 2 }, () =>
      mastodonNote(bob, { to: [ALICE_URI], cc: [], tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }] }),
    );
    const added = mastodonNote(bob);
    listing(
      t,
      bob,
      [...pins, ...directs].map((note) => note.id),
    );
    const bobId = await followed(t, bob);
    for (const note of [...pins, ...directs, added]) {
      await posted(t, bob, note);
    }
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      expect(await sql(t.store, "SELECT refresh, count(*) AS n FROM collection_pins_pending GROUP BY refresh")).toEqual(
        [{ refresh: 1, n: MAX_REMOTE_PINS }],
      );
      expect(await t.post(bob, addOrRemove("Add", bob, added.id))).toBe(202);
      expect(await pinned(t, bobId, null)).toContain(added.id);
    });
    const hooked = { ...deps(t), store: () => store };
    for (let round = 0; round < 5 && (await syncCollections(t.env, hooked)); round++) {
      // Until no sync is due.
    }
    expect(await pinned(t, bobId, null)).toContain(added.id);
    expect(await pinned(t, bobId, null)).toHaveLength(pins.length + 1);
  });

  it("counts a window of imported sync rows past MAX_REMOTE_PINS as full: 25 or 21 refresh rows refuse an Add, 20 admit it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    await sql(t.store, "DELETE FROM collection_syncs");
    const [first, second] = [mastodonNote(bob), mastodonNote(bob)];
    await posted(t, bob, first);
    await posted(t, bob, second);
    const imported = (n: number) =>
      sql(
        t.store,
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
				INSERT INTO collection_pins_pending (account_id, uri, pinned_at, refresh)
				SELECT ?1, ?3 || '/statuses/imported' || i, '2026-10-01T00:00:00.000Z', 1 FROM k`,
        bobId,
        n,
        bob.uri,
      );
    for (const n of [MAX_REMOTE_PINS + 5, MAX_REMOTE_PINS + 1]) {
      await sql(t.store, "DELETE FROM collection_pins_pending");
      await imported(n);
      expect(await t.post(bob, addOrRemove("Add", bob, first.id))).toBe(202);
      expect(await pinned(t, bobId, null)).toEqual([]);
    }
    // With MAX_REMOTE_PINS of them, as many as a read writes, the window holds no pending row: the Add is admitted.
    await sql(t.store, "DELETE FROM collection_pins_pending");
    await imported(MAX_REMOTE_PINS);
    expect(await t.post(bob, addOrRemove("Add", bob, second.id))).toBe(202);
    expect(await pinned(t, bobId, null)).toEqual([second.id]);
  });
});

describe("a round’s claim of a sync", () => {
  const read = (tags: string[]) => ({
    parts: ALL_PARTS,
    pins: null,
    tags,
    hideCollections: null,
    counts: { statuses: null, following: null, followers: null },
    collections: null,
  });
  const claim = async (t: Setup, now: number) => {
    const sync = await t.store.claimCollectionSync(BUILD, { now });
    if (sync === null || sync === "more") {
      throw new Error("no sync claimed");
    }
    return sync;
  };
  const complete = (t: Setup, sync: Awaited<ReturnType<typeof claim>>, now: number, tags: string[]) =>
    t.store.completeCollectionRead(BUILD, {
      now,
      origin: LOCAL,
      accountUri: sync.accountUri,
      generation: sync.generation,
      token: sync.token,
      ...read(tags),
    });

  it("goes on past syncs it drops, so one round still reaches a due sync behind them", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const tags = `${bob.uri}/collections/tags`;
    t.web.serve(tags, { "@context": AS, id: tags, type: "Collection", items: [hashtag("Cats")] });
    const bobId = await followed(t, bob);
    // MAX_SYNC_ATTEMPTS + 1 syncs out of attempts, due before bob's.
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO accounts (id, uri, username, domain)
			SELECT CAST(980000000000000000 + i AS TEXT), 'https://far.example/users/x' || i, 'x' || i, 'far.example' FROM n`,
      MAX_SYNC_ATTEMPTS + 1,
    );
    await sql(
      t.store,
      `INSERT INTO collection_syncs (account_id, due_at, attempts)
			SELECT id, 0, ? FROM accounts WHERE username GLOB 'x*'`,
      MAX_SYNC_ATTEMPTS,
    );
    await syncCollections(t.env, deps(t));
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Cats"]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
  });

  it("gives a new request its own attempts, so rounds that failed for the older one do not drop it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    t.web.fail(featuredOf(bob), 503);
    const bobId = await followed(t, bob);
    // MAX_SYNC_ATTEMPTS rounds fail for now; the sync waits, out of attempts, for its retry.
    // (The first round reads the other parts through and leaves the sync due; the same call's second round, and
    // every round after, makes no progress.)
    for (let round = 0; round < MAX_SYNC_ATTEMPTS; round++) {
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, deps(t));
    }
    expect(await sql(t.store, "SELECT attempts, due_at > ? AS later FROM collection_syncs", NOW)).toEqual([
      { attempts: MAX_SYNC_ATTEMPTS, later: 1 },
    ]);
    // Bob's Update names a featured collection that answers: read at once.
    const featured2 = `${bob.uri}/collections/featured2`;
    const note = mastodonNote(bob);
    t.web.serve(featured2, { "@context": AS, id: featured2, type: "OrderedCollection", orderedItems: [note.id] });
    t.web.serve(bob.uri, { ...bob.document, featured: featured2 });
    await posted(t, bob, note);
    const update = { "@context": AS, id: `${bob.uri}#updates/${nextId()}`, type: "Update", actor: bob.uri };
    expect(await t.post(bob, { ...update, object: { ...bob.document, featured: featured2 } })).toBe(202);
    await sync(t);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
  });

  it("lets only the current claim end it: a round whose lease ended, or whose sync was asked for anew, changes nothing", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    // Round A's lease ends before it finishes; round B takes the sync over and ends it first.
    const a = await claim(t, NOW);
    const b = await claim(t, NOW + SYNC_LEASE_MS);
    expect(b.token).not.toBe(a.token);
    await complete(t, b, NOW + SYNC_LEASE_MS, ["Newer"]);
    await complete(t, a, NOW + SYNC_LEASE_MS, ["Older"]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Newer"]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);

    // Round C's sync is deleted and asked for anew (the same generation): C's end changes nothing, and the new
    // request still waits.
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, ?)", bobId, NOW);
    const c = await claim(t, NOW);
    await sql(t.store, "DELETE FROM collection_syncs");
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, ?)", bobId, NOW);
    await complete(t, c, NOW, ["Stale"]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Newer"]);
    expect(await sql(t.store, "SELECT generation, read_through FROM collection_syncs")).toEqual([
      { generation: 1, read_through: 0 },
    ]);
  });
});

describe("ends discovery at a synced pin", () => {
  // A sync stores the synced account's own statuses with no quote budget and promotes none it holds, and a quote's
  // verification applies at most QUOTE_AUTHOR_FETCHES author documents, each requesting one sync generation (RES-6).
  // Each chain starts with a delivered activity; chains 1 and 2 have more authors than a quote budget has links, each
  // on a server of its own.
  const LINKS = QUOTE_HOPS + 3;

  // Every job round's collection syncs and quote verifications, as the Queue and cron run them, until none is due.
  async function allRounds(t: Setup) {
    const at = deps(t);
    for (let round = 0; ; round++) {
      expect(round).toBeLessThan(50);
      const syncing = await syncCollections(t.env, at);
      const verifying = await verifyQuotes(t.env, at);
      if (!syncing && !verifying && (await rows(t, "collection_syncs"))[0]!.n === 0) {
        return;
      }
    }
  }

  async function authors(t: Setup, count = LINKS): Promise<TestActor[]> {
    const made: TestActor[] = [];
    for (let i = 0; i < count; i++) {
      made.push(await mastodonActor(t.web, `a${i}`, { origin: `https://a${i}.example`, key: 10 + i }));
    }
    return made;
  }

  // `author`'s status quoting `target` by `quoted`, under a valid stamp of `quoted`, served.
  function quotingServed(t: Setup, author: TestActor, target: string, quoted: TestActor): Note {
    const stamp = `${quoted.uri}/quote_authorizations/${nextId()}`;
    const note = quoting(author, target, stamp);
    serveStamp(t.web, stamp, quoted, note.id, target);
    t.web.serve(note.id, { "@context": AS, ...note });
    return note;
  }

  const quoteOf = async (t: Setup, uri: string) =>
    (
      await sql<{ state: string; hops: number; verify_after: number | null }>(
        t.store,
        "SELECT q.state, q.hops, q.verify_after FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?",
        uri,
      )
    )[0];

  const requested = (t: Setup, actor: TestActor) =>
    t.web.fetched.some((url) => url.startsWith(new URL(actor.uri).origin));

  it("leaves a new pin's quote unworked: the next author is never requested (chain 1)", async () => {
    const t = await setup();
    const a = await authors(t);
    // Aᵢ pins Pᵢ, which quotes Sᵢ₊₁ by Aᵢ₊₁.
    const s = a.map((author) => mastodonNote(author));
    const p = a.slice(0, -1).map((author, i) => quotingServed(t, author, s[i + 1]!.id, a[i + 1]!));
    a.forEach((author, i) => {
      t.web.serve(s[i]!.id, { "@context": AS, ...s[i] });
      serveFeatured(t.web, author, i < p.length ? [p[i]!.id] : []);
    });
    await followed(t, a[0]!);
    expect(await t.post(a[0]!, create(a[0]!, s[0]!))).toBe(202);
    await allRounds(t);
    expect(await pinned(t, (await accountId(t.store, a[0]!.uri))!, null)).toEqual([p[0]!.id]);
    expect(await quoteOf(t, p[0]!.id)).toEqual({ state: "pending", hops: 0, verify_after: null });
    for (const author of a.slice(1)) {
      expect(requested(t, author)).toBe(false);
      expect(await accountId(t.store, author.uri)).toBeUndefined();
    }

    // The same pin delivered in an Add (after a Remove: an Add of a pinned status changes nothing) arrives as a root:
    // its quote is verified, which stores A₁, whose sync stores P₁ with its quote unworked in turn.
    expect(await t.post(a[0]!, addOrRemove("Remove", a[0]!, p[0]!.id))).toBe(202);
    expect(await t.post(a[0]!, addOrRemove("Add", a[0]!, p[0]!.id))).toBe(202);
    await allRounds(t);
    expect(await quoteOf(t, p[0]!.id)).toMatchObject({ state: "accepted", hops: QUOTE_HOPS });
    expect(t.web.fetched).toEqual(expect.arrayContaining([s[1]!.id, a[1]!.uri, featuredOf(a[1]!), p[1]!.id]));
    expect(await quoteOf(t, p[1]!.id)).toEqual({ state: "pending", hops: 0, verify_after: null });
    for (const author of a.slice(2)) {
      expect(requested(t, author)).toBe(false);
    }
  });

  it("promotes no pin it holds: the quoted chain stops at its budget (chain 2)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const a = await authors(t);
    // Pᵢ by Aᵢ quotes Pᵢ₊₁ by Aᵢ₊₁, and Aᵢ's featured collection lists Pᵢ; bob's delivered status quotes P₀.
    const last = mastodonNote(a.at(-1)!);
    t.web.serve(last.id, { "@context": AS, ...last });
    const p: Note[] = [last];
    for (let i = LINKS - 2; i >= 0; i--) {
      p.unshift(quotingServed(t, a[i]!, p[0]!.id, a[i + 1]!));
    }
    a.forEach((author, i) => serveFeatured(t.web, author, [p[i]!.id]));
    await followed(t, bob);
    const root = quotingServed(t, bob, p[0]!.id, a[0]!);
    expect(await t.post(bob, create(bob, root))).toBe(202);
    await allRounds(t);
    // P₀ is stored by verification at one hop less, P₁ at none; A₀'s and A₁'s syncs find them held, pin them and fetch
    // each once more (a refresh row: two fetches by the verification, one by the sync), which neither promotes.
    expect([fetchesOf(t, p[0]!.id), fetchesOf(t, p[1]!.id)]).toEqual([3, 3]);
    expect(await quoteOf(t, root.id)).toMatchObject({ state: "accepted", hops: QUOTE_HOPS });
    expect(await quoteOf(t, p[0]!.id)).toMatchObject({ state: "accepted", hops: QUOTE_HOPS - 1 });
    expect(await quoteOf(t, p[1]!.id)).toEqual({ state: "pending", hops: 0, verify_after: null });
    for (const i of [0, 1]) {
      expect(await pinned(t, (await accountId(t.store, a[i]!.uri))!, null)).toEqual([p[i]!.id]);
    }
    for (const author of a.slice(2)) {
      expect(requested(t, author)).toBe(false);
    }

    // The same P₁ delivered in an Add is promoted: its quote is verified, which stores P₂ and A₂.
    expect(await t.post(a[1]!, addOrRemove("Remove", a[1]!, p[1]!.id))).toBe(202);
    expect(await t.post(a[1]!, addOrRemove("Add", a[1]!, p[1]!.id))).toBe(202);
    await allRounds(t);
    expect(await quoteOf(t, p[1]!.id)).toMatchObject({ state: "accepted", hops: QUOTE_HOPS });
    expect(t.web.fetched).toEqual(expect.arrayContaining([p[2]!.id, a[2]!.uri]));
    for (const author of a.slice(4)) {
      expect(requested(t, author)).toBe(false);
    }
  });

  // The quote work of the status `uri` (the verification of the status it quotes).
  const workOf = async (t: Setup, uri: string) =>
    (
      await sql<{ state: string; hops: number; verify_after: number | null; attempts: number; author_fetches: number }>(
        t.store,
        `SELECT q.state, q.hops, q.verify_after, q.attempts, q.author_fetches
				FROM quotes q JOIN statuses s ON s.id = q.status_id WHERE s.uri = ?`,
        uri,
      )
    )[0];

  const fetchesOf = (t: Setup, uri: string) => t.web.fetched.filter((url) => url === uri).length;

  // One job round's quote verifications at `at` through `store`; a round the Store refuses ends as a dead round does
  // (its claim held until the lease ends).
  async function quoteRound(t: Setup, at: number, store: StoreStub = t.store, loader = t.web.loader) {
    try {
      await verifyQuotes(t.env, { ...inboxDeps(() => store, loader), now: () => at });
    } catch (error) {
      if (!(error instanceof StoreUnavailableError)) {
        throw error;
      }
    }
  }

  // bob delivers R, which quotes Q by A; Q quotes Q′ by B, and Q′ quotes Q″ by C, each under a valid stamp. Every fetch
  // of an account's featured collection lists MAX_REMOTE_PINS statuses it did not list before. Every quote round is
  // dropped after an author stage whose work has fewer than `dropBelow` author fetches, the Store having committed it;
  // the clock moves past ACCOUNT_STALE_MS (and so QUOTE_LEASE_MS) before each next claim, so the author is stale again.
  async function interruptedAuthors(dropBelow: number) {
    expect(ACCOUNT_STALE_MS).toBeGreaterThan(QUOTE_LEASE_MS);
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const [a, b, c] = (await authors(t, 3)) as [TestActor, TestActor, TestActor];
    const q2 = mastodonNote(c);
    t.web.serve(q2.id, { "@context": AS, ...q2 });
    const q1 = quotingServed(t, b, q2.id, c);
    const q = quotingServed(t, a, q1.id, b);
    const root = quotingServed(t, bob, q.id, a);
    const generations = new Map<string, number>();
    const pins: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new Request(input, init).url;
      const owner = [bob, a, b, c].find((actor) => featuredOf(actor) === url);
      if (owner !== undefined) {
        generations.set(owner.uri, (generations.get(owner.uri) ?? 0) + 1);
        const listed = Array.from({ length: MAX_REMOTE_PINS }, () => mastodonNote(owner));
        for (const note of listed) {
          t.web.serve(note.id, { "@context": AS, ...note });
          pins.push(note.id);
        }
        serveFeatured(
          t.web,
          owner,
          listed.map((note) => note.id),
        );
      }
      return t.web.fetch(input, init);
    }) as typeof globalThis.fetch;
    const loader = { ...t.web.loader, fetch };
    const stub = t.store as unknown as Record<PropertyKey, (...args: unknown[]) => Promise<unknown>>;
    const dropping = new Proxy(t.store, {
      get(_target, key) {
        if (key !== "completeQuote") {
          return (...args: unknown[]) => stub[key]!(...args);
        }
        return async (build: string, input: QuoteVerification) => {
          const result = await stub[key]!(build, input);
          const [work] = await sql<{ n: number }>(
            t.store,
            "SELECT author_fetches AS n FROM quotes WHERE status_id = ?",
            input.statusId,
          );
          if (input.stage === "author" && work!.n < dropBelow) {
            throw new StoreUnavailableError("maintenance");
          }
          return result;
        };
      },
    });
    await followed(t, bob);
    expect(await t.post(bob, create(bob, root))).toBe(202);
    let at = NOW;
    for (let claim = 0; ; claim++) {
      expect(claim).toBeLessThan(4 * QUOTE_AUTHOR_FETCHES);
      const syncs = { ...inboxDeps(() => t.store, loader), now: () => at };
      for (let round = 0; await syncCollections(t.env, syncs); round++) {
        expect(round).toBeLessThan(20);
      }
      await quoteRound(t, at, dropping, loader);
      const [due] = await sql<{ n: number }>(
        t.store,
        "SELECT count(*) AS n FROM quotes WHERE verify_after IS NOT NULL",
      );
      if (due!.n === 0 && (await rows(t, "collection_syncs"))[0]!.n === 0) {
        break;
      }
      at += ACCOUNT_STALE_MS + 1;
    }
    const stored = async () =>
      (
        await sql<{ n: number }>(
          t.store,
          "SELECT count(*) AS n FROM statuses WHERE uri IN (SELECT value FROM json_each(?))",
          JSON.stringify(pins),
        )
      )[0]!.n;
    return { t, bob, a, b, c, root, q, q1, q2, generations, stored };
  }

  it(
    "counts each author document a quote applies, interrupted rounds included: 13 for a root at QUOTE_HOPS (chain 3)",
    { timeout: 180_000 },
    async () => {
      const { t, bob, a, b, c, root, q, q1, generations, stored } = await interruptedAuthors(QUOTE_AUTHOR_FETCHES);
      // Each quoted status brings QUOTE_AUTHOR_FETCHES author documents, the last of them in a round that goes on to
      // store it, and each document a sync generation listing MAX_REMOTE_PINS new pins; the root's author brings one.
      expect([fetchesOf(t, a.uri), fetchesOf(t, b.uri)]).toEqual([QUOTE_AUTHOR_FETCHES, QUOTE_AUTHOR_FETCHES]);
      expect(Object.fromEntries(generations)).toEqual({
        [bob.uri]: 1,
        [a.uri]: QUOTE_AUTHOR_FETCHES,
        [b.uri]: QUOTE_AUTHOR_FETCHES,
      });
      const documents = 1 + QUOTE_HOPS * QUOTE_AUTHOR_FETCHES;
      expect(documents).toBe(13);
      expect([...generations.values()].reduce((sum, n) => sum + n, 0)).toBe(documents);
      expect(await stored()).toBe(documents * MAX_REMOTE_PINS);
      expect(await workOf(t, root.id)).toMatchObject({ state: "accepted", attempts: 0, author_fetches: 6 });
      expect(await workOf(t, q.id)).toMatchObject({ state: "accepted", hops: 1, attempts: 0, author_fetches: 6 });
      // Q′ is stored at 0 hops: nothing past it is requested.
      expect(await workOf(t, q1.id)).toMatchObject({
        state: "pending",
        hops: 0,
        verify_after: null,
        author_fetches: 0,
      });
      expect(t.web.fetched.some((url) => url.startsWith(new URL(c.uri).origin))).toBe(false);
    },
  );

  it(
    "ends a quote's work with no fetch once its author fetches are spent, however its rounds end (chain 3)",
    { timeout: 180_000 },
    async () => {
      const { t, bob, a, b, root, q, generations } = await interruptedAuthors(QUOTE_AUTHOR_FETCHES + 1);
      expect(fetchesOf(t, a.uri)).toBe(QUOTE_AUTHOR_FETCHES);
      expect(Object.fromEntries(generations)).toEqual({ [bob.uri]: 1, [a.uri]: QUOTE_AUTHOR_FETCHES });
      expect(await workOf(t, root.id)).toMatchObject({
        state: "pending",
        verify_after: null,
        attempts: 0,
        author_fetches: QUOTE_AUTHOR_FETCHES,
      });
      expect(await statusRow(t.store, q.id)).toBeUndefined();
      expect(t.web.fetched.some((url) => url.startsWith(new URL(b.uri).origin))).toBe(false);
    },
  );

  // A quoted status Q on a server of its own, served naming the author `authorOf(n)` at its nth fetch, each author
  // served; bob's delivered R quotes it. The rounds run at each due time until none is.
  async function shifting(authorOf: (fetch: number) => number) {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const origin = "https://shifting.example";
    const named: TestActor[] = [];
    for (let i = 0; i < QUOTE_AUTHOR_FETCHES + 2; i++) {
      named.push(await mastodonActor(t.web, `w${i}`, { origin, key: 20 }));
    }
    const q = mastodonNote(named[0]!);
    let fetches = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).url === q.id) {
        const author = named[authorOf(fetches++)]!;
        t.web.serve(q.id, { "@context": AS, ...q, attributedTo: author.uri });
      }
      return t.web.fetch(input, init);
    }) as typeof globalThis.fetch;
    const loader = { ...t.web.loader, fetch };
    const root = quotingServed(t, bob, q.id, named[1]!);
    await followed(t, bob);
    expect(await t.post(bob, create(bob, root))).toBe(202);
    let at: number | null = NOW;
    for (let round = 0; at !== null; round++) {
      expect(round).toBeLessThan(2 * QUOTE_AUTHOR_FETCHES);
      await quoteRound(t, at, t.store, loader);
      const [next] = await sql<{ at: number | null }>(t.store, "SELECT min(verify_after) AS at FROM quotes");
      at = next!.at;
    }
    const authors = await sql<{ uri: string }>(
      t.store,
      "SELECT uri FROM accounts WHERE uri GLOB ? ORDER BY uri",
      `${origin}/*`,
    );
    return { t, root, q, named, authors: authors.map((row) => row.uri) };
  }

  it("stores one author an attempt for a quoted status whose author changes at each fetch (chain 4)", async () => {
    const { t, root, q, named, authors } = await shifting((n) => n);
    // One author stored an attempt, each attempt charged for the change; the work ends after the last.
    expect(authors).toEqual(named.slice(0, QUOTE_AUTHOR_FETCHES).map((actor) => actor.uri));
    expect(await workOf(t, root.id)).toMatchObject({
      state: "pending",
      verify_after: null,
      attempts: 1 + QUOTE_BACKOFF_MS.length,
      author_fetches: QUOTE_AUTHOR_FETCHES,
    });
    expect(await statusRow(t.store, q.id)).toBeUndefined();
  });

  it("verifies a quote whose quoted status's author changed once, under the second author (chain 4)", async () => {
    const { t, root, q, named, authors } = await shifting((n) => Math.min(n, 1));
    expect(authors).toEqual([named[0]!.uri, named[1]!.uri]);
    expect(await workOf(t, root.id)).toMatchObject({ state: "accepted", attempts: 1, author_fetches: 2 });
    const [author] = await sql<{ uri: string }>(
      t.store,
      "SELECT a.uri FROM statuses s JOIN accounts a ON a.id = s.account_id WHERE s.uri = ?",
      q.id,
    );
    expect(author!.uri).toBe(named[1]!.uri);
  });

  it("keeps a quote's retries after its author is stored: five stamp failures, then a valid stamp (chain 5)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const [a] = (await authors(t, 1)) as [TestActor];
    const q = mastodonNote(a);
    t.web.serve(q.id, { "@context": AS, ...q });
    const root = quotingServed(t, bob, q.id, a);
    const stamp = root.quoteAuthorization as string;
    const valid = t.web.served.get(stamp)!;
    t.web.fail(stamp, 503);
    await followed(t, bob);
    expect(await t.post(bob, create(bob, root))).toBe(202);
    // The first attempt stores A and Q, and fails at the stamp; four retries fail too, and the last one finds it.
    let at = NOW;
    await quoteRound(t, at);
    for (const [i, delay] of QUOTE_BACKOFF_MS.entries()) {
      if (i === QUOTE_BACKOFF_MS.length - 1) {
        t.web.served.set(stamp, valid);
      }
      at += delay;
      await quoteRound(t, at);
    }
    expect(fetchesOf(t, stamp)).toBe(1 + QUOTE_BACKOFF_MS.length);
    expect(await workOf(t, root.id)).toMatchObject({
      state: "accepted",
      attempts: QUOTE_BACKOFF_MS.length,
      author_fetches: 1,
    });
  });
});

// A remote account's counts (ProcessAccountService#set_fetchable_attributes!): the totalItems of its outbox, following
// and followers collections, read by the network part of a sync (federation/collections.ts readNetwork) and stored by
// completeCollectionRead.
type Counts = { statuses_count: number; following_count: number; followers_count: number };
type CountedAccount = Counts & Account;

// A Mastodon-shaped collection of `actor` with `totalItems` (left out when undefined) and, when shown, a first page.
function counted(actor: TestActor, kind: "outbox" | "following" | "followers", totalItems: unknown, shown = true) {
  const id = `${actor.uri}/${kind}`;
  return {
    "@context": AS,
    id,
    type: "OrderedCollection",
    ...(totalItems === undefined ? {} : { totalItems }),
    ...(shown ? { first: `${id}?page=1` } : {}),
  };
}

// The three collections, each with its totalItems; following and followers show their items.
function serveCounts(t: Setup, actor: TestActor, outbox: unknown, following: unknown, followers: unknown) {
  t.web.serve(`${actor.uri}/outbox`, counted(actor, "outbox", outbox));
  t.web.serve(`${actor.uri}/following`, counted(actor, "following", following));
  t.web.serve(`${actor.uri}/followers`, counted(actor, "followers", followers));
}

// The account's counts as presented: [statuses, following, followers].
async function presentedCounts(t: Setup, accountId: string): Promise<number[]> {
  const { body } = await t.api<CountedAccount>(`/api/v1/accounts/${accountId}`, null);
  return [body.statuses_count, body.following_count, body.followers_count];
}

async function hidden(t: Setup, accountId: string): Promise<boolean | null> {
  return (await t.api<CountedAccount>(`/api/v1/accounts/${accountId}`, null)).body.hide_collections;
}

// The account's counts as stored: [statuses, following, followers].
async function storedCounts(t: Setup, accountId: string): Promise<unknown[]> {
  const [row] = await sql<{ s: number; g: number; f: number }>(
    t.store,
    "SELECT statuses_count AS s, following_count AS g, followers_count AS f FROM accounts WHERE id = ?",
    accountId,
  );
  return [row?.s, row?.g, row?.f];
}

// The actor's Update of its own document, which stores it again and asks for a sync (a new generation).
async function updated(t: Setup, actor: TestActor, document: Record<string, unknown> = actor.document) {
  t.web.serve(actor.uri, document);
  const update = { "@context": AS, id: `${actor.uri}#updates/${nextId()}`, type: "Update", actor: actor.uri };
  expect(await t.post(actor, { ...update, object: document })).toBe(202);
}

const syncRows = (t: Setup) =>
  sql<{ parts_read: number; generation: number; read_through: number }>(
    t.store,
    "SELECT parts_read, generation, read_through FROM collection_syncs",
  );

describe("learning a remote account’s counts from its collections", () => {
  it("takes the outbox, following and followers totalItems, reading the followers even when the following hides", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    t.web.serve(`${bob.uri}/outbox`, counted(bob, "outbox", 42));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1_234, false));
    const bobId = await followed(t, bob);
    // Never learned: 0, as an account_stats row Mastodon has not filled.
    expect(await presentedCounts(t, bobId)).toEqual([0, 0, 0]);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([42, 7, 1_234]);
    // hide_collections does not zero them (REST::AccountSerializer shows both).
    expect(await hidden(t, bobId)).toBe(true);

    // The following hides its items now: the followers collection is still fetched, for its count.
    t.web.serve(`${bob.uri}/outbox`, counted(bob, "outbox", 43));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 8, false));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 1_235));
    const before = t.web.fetched.length;
    await updated(t, bob);
    await sync(t);
    expect(t.web.fetched.slice(before)).toContain(`${bob.uri}/followers`);
    expect(await presentedCounts(t, bobId)).toEqual([43, 8, 1_235]);
    expect(await hidden(t, bobId)).toBe(true);

    // A collection without totalItems, and an outbox that is gone, keep their counts; the followers' changes.
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", undefined));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 99));
    t.web.fail(`${bob.uri}/outbox`, 404);
    await updated(t, bob);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([43, 8, 99]);
    expect(await hidden(t, bobId)).toBe(false);
  });

  it("reads a count only from a collection on the actor’s own origin, fetched by its id", async () => {
    const t = await setup();
    const elsewhere = `${OTHER}/users/bob/outbox`;
    // The outbox on another origin; the following given as an object, which names its id (fetched, not taken).
    const bob = await mastodonActor(t.web, "bob", {
      extra: { outbox: elsewhere, following: { id: `${MASTODON}/users/bob/following`, totalItems: 1_000 } },
    });
    t.web.serve(elsewhere, { "@context": AS, id: elsewhere, type: "OrderedCollection", totalItems: 5 });
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 9));
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([0, 7, 9]);
    expect(t.web.fetched).not.toContain(elsewhere);
    expect(t.web.fetched).toContain(`${bob.uri}/following`);
  });

  it("takes a JSON number’s integer part, a negative as 0, and keeps the count past MAX_ACCOUNT_COUNT or for a non-number", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const learn = async (outbox: unknown, following: unknown, followers: unknown) => {
      serveCounts(t, bob, outbox, following, followers);
      await updated(t, bob);
      await sync(t);
      return presentedCounts(t, bobId);
    };
    serveCounts(t, bob, 11, 22, 33);
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([11, 22, 33]);
    // A fraction is cut, MAX_ACCOUNT_COUNT is stored, a negative is 0 (and 0 replaces a count).
    expect(MAX_ACCOUNT_COUNT).toBe(2 ** 53 - 1);
    expect(await learn(1.9, MAX_ACCOUNT_COUNT, -3)).toEqual([1, MAX_ACCOUNT_COUNT, 0]);
    expect(await learn(11, 22, 33)).toEqual([11, 22, 33]);
    // Past MAX_ACCOUNT_COUNT, not finite (1e400 parses as Infinity), a string: each keeps its count.
    serveCounts(t, bob, 2 ** 53, 0, "5");
    const following = JSON.stringify(counted(bob, "following", 0)).replace('"totalItems":0', '"totalItems":1e400');
    t.web.serveRaw(`${bob.uri}/following`, following);
    await updated(t, bob);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([11, 22, 33]);
    expect(await learn(true, null, 0)).toEqual([11, 22, 0]);
    expect(await storedCounts(t, bobId)).toEqual([11, 22, 0]);
  });

  it("applies what the network part learned while the outbox may be read later, and reads it again", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 9));
    t.web.fail(`${bob.uri}/outbox`, 503);
    const bobId = await followed(t, bob);
    // Both rounds of the call (COLLECTION_SYNCS_PER_ROUND) claim bob's sync, and both find the outbox failing.
    expect(COLLECTION_SYNCS_PER_ROUND).toBe(2);
    await syncCollections(t.env, deps(t));
    expect(await presentedCounts(t, bobId)).toEqual([0, 7, 9]);
    expect(await hidden(t, bobId)).toBe(false);
    const [row] = await syncRows(t);
    expect(row!.parts_read & PART_NETWORK).toBe(0);
    // It answers later: the part is read again and the statuses count learned.
    t.web.serve(`${bob.uri}/outbox`, counted(bob, "outbox", 42));
    await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([42, 7, 9]);
  });

  it("reads the healthy parts and the pending pins beside an outbox that never answers", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    const featured = featuredOf(bob);
    t.web.serve(featured, { "@context": AS, id: featured, type: "OrderedCollection", orderedItems: [note.id] });
    const tags = `${bob.uri}/collections/tags`;
    t.web.serve(tags, { "@context": AS, id: tags, type: "Collection", items: [hashtag("Cats")] });
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 9));
    t.web.fail(`${bob.uri}/outbox`, 503);
    const bobId = await followed(t, bob);
    // The read runs out of attempts with the pin pending, and gives way to it.
    for (let round = 0; round <= MAX_SYNC_ATTEMPTS + 1; round++) {
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, deps(t));
    }
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect((await featuredTags(t, bobId)).map((tag) => tag.name)).toEqual(["Cats"]);
    expect(await presentedCounts(t, bobId)).toEqual([0, 7, 9]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
  });

  it("shows a learned count wherever the account is presented, and keeps it as Kopje stores its statuses and follows", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveCounts(t, bob, 42, 7, 1_234);
    const bobId = await followed(t, bob);
    await sync(t);
    const learned = { statuses_count: 42, following_count: 7, followers_count: 1_234 };
    // Kopje's own recounts are local accounts' only: a stored status, a new local follower and bob's own Follow of
    // alice leave his counts as his server gave them.
    const note = mastodonNote(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const follow = await t.request(`/api/v1/accounts/${bobId}/follow`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.dave}` },
    });
    expect(follow.status).toBe(200);
    const followOfAlice = { "@context": AS, id: `${bob.uri}#follows/${nextId()}`, type: "Follow", actor: bob.uri };
    expect(await t.post(bob, { ...followOfAlice, object: ALICE_URI })).toBe(202);
    expect(await storedCounts(t, bobId)).toEqual([42, 7, 1_234]);

    // As a status's author, and as the author of the status a boost shows.
    const [status] = await sql<{ id: string }>(t.store, "SELECT id FROM statuses WHERE uri = ?", note.id);
    const shown = await t.api<{ account: Counts }>(`/api/v1/statuses/${status!.id}`, "alice");
    expect(shown.body.account).toMatchObject(learned);
    const boost = await t.request(`/api/v1/statuses/${status!.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(boost.status).toBe(200);
    expect((await boost.json<{ reblog: { account: Counts } }>()).reblog.account).toMatchObject(learned);
    // In a notification, and in an account list.
    const notifications = await t.api<{ type: string; account: Counts }[]>("/api/v1/notifications", "alice");
    expect(notifications.body.find((n) => n.type === "follow")?.account).toMatchObject(learned);
    const following = await t.api<CountedAccount[]>(`/api/v1/accounts/${ALICE}/following`, "alice");
    expect(following.body.find((account) => account.id === bobId)).toMatchObject(learned);
    // As the account another moved to (Account#moved).
    await sql(
      t.store,
      `INSERT INTO accounts (id, uri, username, domain, moved_to_account_id)
			VALUES ('933000000000000001', 'https://moved.example/users/carol', 'carol', 'moved.example', ?)`,
      bobId,
    );
    const carol = await t.api<{ moved: Counts }>("/api/v1/accounts/933000000000000001", null);
    expect(carol.body.moved).toMatchObject(learned);
  });

  // A cutover-converted remote account has the counts the conversion leaves it (0: it recounts local ones only),
  // and learns its own the next time its document is stored.
  it("learns the counts of a converted remote account when its document is stored again", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await sql(
      t.store,
      `INSERT INTO accounts (id, uri, username, domain, raw) VALUES ('933000000000000002', ?, 'bob', ?, NULL)`,
      bob.uri,
      new URL(MASTODON).host,
    );
    serveCounts(t, bob, 42, 7, 9);
    await updated(t, bob);
    await sync(t);
    expect(await presentedCounts(t, "933000000000000002")).toEqual([42, 7, 9]);
  });
});

describe("a round’s end with counts (completeCollectionRead)", () => {
  const none = { statuses: null, following: null, followers: null };
  // A claimed round of bob's sync, ended as `accountUri`'s with these counts.
  async function ended(t: Setup, bobId: string, accountUri: string, counts: CollectionCounts) {
    await sql(t.store, "DELETE FROM collection_syncs");
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, ?)", bobId, NOW);
    const sync = await t.store.claimCollectionSync(BUILD, { now: NOW });
    if (sync === null || sync === "more") {
      throw new Error("no sync claimed");
    }
    const { generation, token } = sync;
    const read = { parts: ALL_PARTS, pins: null, tags: null, hideCollections: null, collections: null };
    await t.store.completeCollectionRead(BUILD, {
      now: NOW,
      origin: LOCAL,
      accountUri,
      generation,
      token,
      ...read,
      counts,
    });
  }

  it("stores only counts storedCount keeps, and only on the remote account the round claimed", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    await sql(
      t.store,
      "UPDATE accounts SET statuses_count = 11, following_count = 22, followers_count = 33 WHERE id = ?",
      bobId,
    );
    for (const refused of [-1, 1.5, 2 ** 60, Number.NaN, Number.POSITIVE_INFINITY, "7", null]) {
      const counts = { statuses: refused, following: refused, followers: refused } as unknown as CollectionCounts;
      await ended(t, bobId, bob.uri, counts);
      expect([refused, await storedCounts(t, bobId)]).toEqual([refused, [11, 22, 33]]);
    }
    await ended(t, bobId, bob.uri, { ...none, followers: 5 });
    expect(await storedCounts(t, bobId)).toEqual([11, 22, 5]);
    await ended(t, bobId, bob.uri, { statuses: 0, following: MAX_ACCOUNT_COUNT, followers: 6 });
    expect(await storedCounts(t, bobId)).toEqual([0, MAX_ACCOUNT_COUNT, 6]);
    // A round naming a local account (alice's uri with bob's claim) ends nothing and writes no count.
    const alice = await storedCounts(t, ALICE);
    await ended(t, bobId, ALICE_URI, { statuses: 5, following: 6, followers: 7 });
    expect(await storedCounts(t, ALICE)).toEqual(alice);
    expect(await storedCounts(t, bobId)).toEqual([0, MAX_ACCOUNT_COUNT, 6]);
  });
});

// A round held at its outbox fetch (RemoteWeb.hold) while something commits, then released: what its end writes.
describe("learned counts and what commits while a round fetches", () => {
  async function heldRound(t: Setup, bob: TestActor, now = NOW) {
    const fetch = t.web.hold(`${bob.uri}/outbox`);
    // The counts as stored right after each completion of the call (the first is the held round's).
    const ends: unknown[][] = [];
    const bobId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", bob.uri))[0]!.id;
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      ends.push(await storedCounts(t, bobId));
    });
    const round = syncCollections(t.env, { ...deps(t), now: () => now, store: () => store });
    await fetch.reached;
    return { release: fetch.release, round, ends, bobId };
  }

  it("changes neither counts nor hide_collections from a stale round’s end, and the new generation writes its own", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // The document the held round reads hides the network (its following shows no items).
    t.web.serve(`${bob.uri}/outbox`, counted(bob, "outbox", 1));
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7, false));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 9));
    const bobId = await followed(t, bob);
    const fetch = t.web.hold(`${bob.uri}/outbox`);
    const ends: unknown[] = [];
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      const [row] = await sql<{ hidden: number | null }>(
        t.store,
        "SELECT hide_collections AS hidden FROM accounts WHERE id = ?",
        bobId,
      );
      ends.push([...(await storedCounts(t, bobId)), row?.hidden]);
    });
    const round = syncCollections(t.env, { ...deps(t), store: () => store });
    await fetch.reached;
    // Bob's Update while the round fetches: a new generation, which shows the network.
    serveCounts(t, bob, 2, 8, 10);
    await updated(t, bob);
    fetch.release();
    await round;
    // The held round's end wrote neither; the call's next round read the new generation and wrote both.
    expect(ends).toEqual([
      [0, 0, 0, null],
      [2, 8, 10, 0],
    ]);
    expect(await hidden(t, bobId)).toBe(false);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
  });

  it("writes no count from a round whose lease ended and which another round took over, nor from its late end", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveCounts(t, bob, 1, 7, 9);
    const bobId = await followed(t, bob);
    const held = await heldRound(t, bob);
    // Past the lease, another round claims the sync and ends it with the counts it reads.
    serveCounts(t, bob, 2, 8, 10);
    await syncCollections(t.env, { ...deps(t), now: () => NOW + SYNC_LEASE_MS });
    expect(await storedCounts(t, bobId)).toEqual([2, 8, 10]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
    // The first round's end comes after: its claim is gone, and it writes nothing.
    serveCounts(t, bob, 3, 11, 12);
    held.release();
    await held.round;
    expect(held.ends).toEqual([[2, 8, 10]]);
    expect(await storedCounts(t, bobId)).toEqual([2, 8, 10]);
  });

  it("writes no count once the account is suspended, or its domain blocked, while the round fetches", async () => {
    for (const commit of ["suspension", "domain block"] as const) {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      serveCounts(t, bob, 1, 7, 9);
      const bobId = await followed(t, bob);
      const held = await heldRound(t, bob);
      if (commit === "suspension") {
        await runInDurableObject(t.store, (_instance, state) =>
          state.storage.transactionSync(() => suspendRemote(new Db(state.storage.sql), bobId, null, NOW)),
        );
      } else {
        await blockDomain(t.store, new URL(MASTODON).host);
      }
      held.release();
      await held.round;
      expect([commit, held.ends]).toEqual([commit, [[0, 0, 0]]]);
      expect([commit, await rows(t, "collection_syncs")]).toEqual([commit, [{ n: 0 }]]);
    }
  });
});

// The network part's documents under NETWORK_CAPS (RES-6): its three fit one round's fetches and bytes together.
describe("the network part within one round", () => {
  // The collections padded to `bytes` of JSON each, with their counts.
  function padded(actor: TestActor, kind: "outbox" | "following" | "followers", total: number, bytes: number) {
    const body = counted(actor, kind, total);
    const length = new TextEncoder().encode(JSON.stringify({ ...body, pad: "" })).length;
    return { ...body, pad: "x".repeat(bytes - length) };
  }

  // Whether the first round of a call read every part through (the sync is gone, or holds no pending part).
  async function firstRound(t: Setup) {
    const after: unknown[] = [];
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      after.push(await syncRows(t));
    });
    await syncCollections(t.env, { ...deps(t), store: () => store });
    return after[0];
  }

  it("settles three documents past their cap in one round as unreadable, though the loader’s own cap admits each", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bytes = 700 * 1024;
    expect(bytes).toBeGreaterThan(NETWORK_CAPS.documentBytes);
    expect(bytes).toBeLessThanOrEqual(DOCUMENT_BODY_LIMIT);
    // At the loader's own cap, the three would take more than the round's bytes: the outbox would starve.
    expect(3 * bytes).toBeGreaterThan(REQUEST_MAX_BYTES);
    t.web.serve(`${bob.uri}/outbox`, padded(bob, "outbox", 42, bytes));
    t.web.serve(`${bob.uri}/following`, padded(bob, "following", 7, bytes));
    t.web.serve(`${bob.uri}/followers`, padded(bob, "followers", 9, bytes));
    const bobId = await followed(t, bob);
    expect(await firstRound(t)).toEqual([]);
    expect(await presentedCounts(t, bobId)).toEqual([0, 0, 0]);
    // Unreadable, as a permanent failure is: the network is hidden.
    expect(await hidden(t, bobId)).toBe(true);
  });

  it("learns from documents just within the cap, and settles an outbox past it with no count", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    t.web.serve(`${bob.uri}/outbox`, padded(bob, "outbox", 42, NETWORK_CAPS.documentBytes + 1));
    t.web.serve(`${bob.uri}/following`, padded(bob, "following", 7, NETWORK_CAPS.documentBytes));
    t.web.serve(`${bob.uri}/followers`, padded(bob, "followers", 9, NETWORK_CAPS.documentBytes));
    const bobId = await followed(t, bob);
    expect(await firstRound(t)).toEqual([]);
    expect(await presentedCounts(t, bobId)).toEqual([0, 7, 9]);
    expect(await hidden(t, bobId)).toBe(false);
  });

  // RemoteLoaders capped: its memo is its own, so a document the round's ordinary loader read within its 1 MiB is
  // fetched again under NETWORK_CAPS, with the same signer and from the same round.
  it("fetches a document the featured part read again for the network part, and refuses it under the cap", async () => {
    const t = await setup();
    const shared = `${MASTODON}/users/bob/outbox`;
    const bob = await mastodonActor(t.web, "bob", { extra: { featured: shared } });
    const body = { "@context": AS, id: shared, type: "OrderedCollection", totalItems: 42, orderedItems: [] };
    const length = new TextEncoder().encode(JSON.stringify({ ...body, pad: "" })).length;
    t.web.serve(shared, { ...body, pad: "x".repeat(700 * 1024 - length) });
    t.web.serve(`${bob.uri}/following`, counted(bob, "following", 7));
    t.web.serve(`${bob.uri}/followers`, counted(bob, "followers", 9));
    const bobId = await followed(t, bob);
    const before = t.web.fetched.length;
    expect(await firstRound(t)).toEqual([]);
    const fetches = t.web.fetched
      .slice(before)
      .flatMap((url, i) => (url === shared ? [t.web.signers[before + i]] : []));
    // Read twice in the one round, signed alike: once for the featured part, once (refused) for the outbox's count.
    expect(fetches).toHaveLength(2);
    expect(fetches[1]).toBe(fetches[0]);
    expect(await presentedCounts(t, bobId)).toEqual([0, 7, 9]);
    expect(await pinned(t, bobId, null)).toEqual([]);
  });

  it("draws the network part’s fetches from the round’s one budget, after the featured part’s", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    // The featured collection redirects MAX_REDIRECTS times (six fetches), so the network part has two left.
    const featured = featuredOf(bob);
    for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
      t.web.redirect(hop === 0 ? featured : `${featured}?hop=${hop}`, `${featured}?hop=${hop + 1}`);
    }
    const last = `${featured}?hop=${MAX_REDIRECTS}`;
    t.web.serve(last, { "@context": AS, id: last, type: "OrderedCollection", orderedItems: [] });
    serveCounts(t, bob, 42, 7, 9);
    const bobId = await followed(t, bob);
    const after: unknown[] = [];
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      after.push(await syncRows(t));
    });
    await syncCollections(t.env, { ...deps(t), store: () => store });
    // The first round's outbox fetch found the budget spent: the part waits, its two counts applied.
    const [first] = after[0] as { parts_read: number }[];
    expect(MAX_REDIRECTS + 1 + 2).toBe(REQUEST_MAX_FETCHES);
    expect(first!.parts_read & PART_NETWORK).toBe(0);
    await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
    await sync(t);
    expect(await presentedCounts(t, bobId)).toEqual([42, 7, 9]);
  });

  it("hides the network for oversized following and followers, as unreadable, and reaches the pins in the generation", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveCounts(t, bob, 1, 7, 9);
    const bobId = await followed(t, bob);
    await sync(t);
    expect(await hidden(t, bobId)).toBe(false);
    // Both now past the cap, read as an ordinary refusal is (hidden); a pin Kopje does not have.
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    const featured = featuredOf(bob);
    t.web.serve(featured, { "@context": AS, id: featured, type: "OrderedCollection", orderedItems: [note.id] });
    t.web.serve(`${bob.uri}/outbox`, counted(bob, "outbox", 42));
    t.web.serve(`${bob.uri}/following`, padded(bob, "following", 8, NETWORK_CAPS.documentBytes + 1));
    t.web.serve(`${bob.uri}/followers`, padded(bob, "followers", 10, NETWORK_CAPS.documentBytes + 1));
    await updated(t, bob);
    const before = t.web.fetched.length;
    // One call: its first round reads every part through, its second fetches the pin.
    const after: unknown[] = [];
    const store = storeWithHook(t, "completeCollectionRead", async () => {
      after.push(await syncRows(t));
    });
    expect(await syncCollections(t.env, { ...deps(t), store: () => store })).toBe(false);
    expect(after).toEqual([[{ parts_read: 0, generation: 1, read_through: 1 }]]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
    expect(await pinned(t, bobId, null)).toEqual([note.id]);
    expect(await presentedCounts(t, bobId)).toEqual([42, 7, 9]);
    expect(await hidden(t, bobId)).toBe(true);
    const fetched = t.web.fetched.slice(before);
    for (const url of [`${bob.uri}/outbox`, `${bob.uri}/following`, `${bob.uri}/followers`, note.id]) {
      expect([url, fetched.filter((u) => u === url).length]).toEqual([url, 1]);
    }
  });

  it("follows one redirect per document: two each settle in one round as unreadable, one each are learned", async () => {
    for (const hops of [2, 1]) {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      for (const [kind, total] of [
        ["outbox", 42],
        ["following", 7],
        ["followers", 9],
      ] as const) {
        const url = `${bob.uri}/${kind}`;
        for (let hop = 0; hop < hops; hop++) {
          t.web.redirect(hop === 0 ? url : `${url}?hop=${hop}`, `${url}?hop=${hop + 1}`);
        }
        t.web.serve(`${url}?hop=${hops}`, counted(bob, kind, total));
      }
      const bobId = await followed(t, bob);
      const before = t.web.fetched.length;
      expect([hops, await firstRound(t)]).toEqual([hops, []]);
      // Each document cost two requests at most: three of them fit the round's REQUEST_MAX_FETCHES.
      const network = t.web.fetched.slice(before).filter((url) => /\/(outbox|following|followers)/.test(url));
      expect([hops, network.length]).toEqual([hops, 3 * 2]);
      expect([hops, await presentedCounts(t, bobId)]).toEqual([hops, hops === 1 ? [42, 7, 9] : [0, 0, 0]]);
      expect([hops, await hidden(t, bobId)]).toEqual([hops, hops === 2]);
    }
  });
});

// RES-6: the most HTTP requests one generation of a sync makes, computed from the constants. Every read claim reads
// every unread part with each document redirected as far as its loader allows, each hop sent `sends` times (twice when
// draft-cavage is answered 400 or 401 and the loader retries with RFC 9421), cut by the round's REQUEST_MAX_FETCHES;
// a part is read through at the last of its MAX_SYNC_ATTEMPTS claims; then MAX_REMOTE_PINS pending statuses are
// fetched one per MAX_SYNC_ATTEMPTS claims, each round its whole budget. A call (COLLECTION_SYNCS_PER_ROUND claims)
// may run two rounds of one generation.
describe("the requests of one generation", () => {
  it("bounds them before and after the network part reads the outbox", () => {
    const before = generationRequests({ documents: 2, redirects: MAX_REDIRECTS });
    const network = NETWORK_READ;
    const after = generationRequests(network);
    // Every hop answered 400 or 401 to draft-cavage and sent again with RFC 9421 (loader.ts RETRY_STATUSES).
    const retried = generationRequests(network, 2);
    console.info(
      `Requests of one generation: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}, retried ${JSON.stringify(retried)}`,
    );
    const figures = { readClaims: 16, perCall: 16, perGeneration: 632 };
    expect({ before, after, retried }).toEqual({
      before: { ...figures, networkPerRound: 8, networkPerGeneration: 128, networkHealthy: 2 },
      after: { ...figures, networkPerRound: 6, networkPerGeneration: 96, networkHealthy: 3 },
      retried: { ...figures, networkPerRound: 8, networkPerGeneration: 128, networkHealthy: 3 },
    });
  });

  // RES-6's quote chain: each of its author documents may store one destination of a pending move through its sync,
  // and that destination's own document asks for one generation (it names no destination: one with a movedTo of its
  // own is not stored), so each document leads to two generations. Handle invalidation, which a destination's handle
  // can cause, is bounded apart (ACCOUNT_STALE_MS) and not counted here.
  it("bounds the quote chain's author documents with their destinations", () => {
    const documents = 1 + QUOTE_HOPS * QUOTE_AUTHOR_FETCHES;
    const generations = documents * 2;
    const { perGeneration } = generationRequests(NETWORK_READ);
    expect({
      documents,
      generations,
      requests: generations * perGeneration,
      pins: generations * MAX_REMOTE_PINS,
    }).toEqual({ documents: 13, generations: 26, requests: 16_432, pins: 520 });
  });

  // The pin phase at its worst, through the real Worker and Store: MAX_REMOTE_PINS + 5 statuses listed on the origin
  // (bob's own, his direct ones and another author's, every other one stored, so pending and refresh rows mixed),
  // handed to the read's end directly so that replacePins alone bounds the rows; every listed document behind three
  // same-origin redirects, each hop answered 401 to draft-cavage and taken with the RFC 9421 retry
  // (REQUEST_MAX_FETCHES requests), its last hop answering 503 to the first two chains and the edited document to the
  // third, so each row spends MAX_SYNC_ATTEMPTS claims of a whole budget before it makes progress.
  it("bounds the pin phase with every listed status stored or not at its worst", { timeout: 120_000 }, async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const mallory = await mastodonActor(t.web, "mallory", { key: 2 });
    const bobId = await followed(t, bob);
    await followed(t, mallory);
    const direct = { to: [ALICE_URI], cc: [], tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }] };
    const notes = Array.from({ length: MAX_REMOTE_PINS + 5 }, (_, i) =>
      i % 5 === 1 ? mastodonNote(mallory) : i % 5 === 2 ? mastodonNote(bob, direct) : mastodonNote(bob),
    );
    for (const [i, note] of notes.entries()) {
      if (i % 2 === 0) {
        const author = note.attributedTo === bob.uri ? bob : mallory;
        expect(await t.post(author, create(author, note))).toBe(202);
      }
    }
    await sql(t.store, "DELETE FROM collection_syncs");
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at) VALUES (?, 0)", bobId);
    const read = await t.store.claimCollectionSync(BUILD, { now: NOW });
    if (read === null || read === "more" || read.phase !== "read") {
      throw new Error("no read claimed");
    }
    await t.store.completeCollectionRead(BUILD, {
      now: NOW,
      origin: LOCAL,
      accountUri: bob.uri,
      generation: read.generation,
      token: read.token,
      parts: ALL_PARTS,
      pins: { uris: notes.map((note) => note.id) },
      tags: null,
      hideCollections: null,
      counts: { statuses: null, following: null, followers: null },
      collections: null,
    });
    expect(
      await sql(
        t.store,
        "SELECT refresh, count(*) AS n FROM collection_pins_pending GROUP BY refresh ORDER BY refresh",
      ),
    ).toEqual([
      { refresh: 0, n: MAX_REMOTE_PINS / 2 },
      { refresh: 1, n: MAX_REMOTE_PINS / 2 },
    ]);

    const byId = new Map(notes.map((note) => [note.id, note]));
    const chains = new Map<string, number>();
    const requests: string[] = [];
    const hostile = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const [base, hop] = request.url.split("?hop=") as [string, string | undefined];
      const note = byId.get(base);
      if (note === undefined) {
        return t.web.fetch(input, init);
      }
      requests.push(request.url);
      if (!request.headers.has("signature-input")) {
        return new Response(null, { status: 401 });
      }
      const n = hop === undefined ? 0 : Number(hop);
      if (n < 3) {
        return new Response(null, { status: 302, headers: { location: `${base}?hop=${n + 1}` } });
      }
      const chain = (chains.get(base) ?? 0) + 1;
      chains.set(base, chain);
      if (chain < MAX_SYNC_ATTEMPTS) {
        return new Response(null, { status: 503 });
      }
      const html = "<p>edited</p>";
      return Response.json(
        { "@context": AS, ...note, content: html, contentMap: { en: html }, updated: "2026-10-11T18:00:00Z" },
        { headers: { "content-type": "application/activity+json" } },
      );
    }) as typeof fetch;
    const at = { ...deps(t, { ...t.web.loader, fetch: hostile }), now: () => NOW };
    for (let call = 0; (await rows(t, "collection_syncs"))[0]!.n > 0; call++) {
      expect(call).toBeLessThan(MAX_REMOTE_PINS * MAX_SYNC_ATTEMPTS);
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, at);
    }
    // Each of the first MAX_REMOTE_PINS was asked for in MAX_SYNC_ATTEMPTS chains of REQUEST_MAX_FETCHES requests, and
    // none after them ever: the pin claims' worst. With the read's worst (MAX_SYNC_ATTEMPTS claims of a whole budget
    // for each of its three parts, "bounds them" below), the generation stays within 552 requests.
    const first = notes.slice(0, MAX_REMOTE_PINS).map((note) => note.id);
    expect(first.map((uri) => requests.filter((url) => url.startsWith(uri)).length)).toEqual(
      first.map(() => MAX_SYNC_ATTEMPTS * REQUEST_MAX_FETCHES),
    );
    expect(requests.filter((url) => notes.slice(MAX_REMOTE_PINS).some((note) => url.startsWith(note.id)))).toEqual([]);
    expect(requests.length).toBe(MAX_REMOTE_PINS * MAX_SYNC_ATTEMPTS * REQUEST_MAX_FETCHES);
    expect(3 * MAX_SYNC_ATTEMPTS * REQUEST_MAX_FETCHES + requests.length).toBe(552);
    // The updates: bob's own among the first MAX_REMOTE_PINS, each once; another author's and those after none.
    const edited = await sql<{ uri: string }>(
      t.store,
      "SELECT uri FROM statuses WHERE uri IN (SELECT value FROM json_each(?)) AND content = '<p>edited</p>'",
      JSON.stringify(notes.map((note) => note.id)),
    );
    expect(edited.map((row) => row.uri).toSorted()).toEqual(
      notes
        .slice(0, MAX_REMOTE_PINS)
        .filter((note) => note.attributedTo === bob.uri)
        .map((note) => note.id)
        .toSorted(),
    );
  });
});

// D9, Mastodon's AccountRefreshWorker: a sync asked for with refresh refetches the account's document and confirms its
// claim (federation/collections.ts refetchDocument) while its handle is invalidated, before the collections are read.
describe("the document part of a refresh (D9)", () => {
  const webfinger = webfingerUrl("bob", "mastodon.example");

  // bob stored, then invalidated with a refresh asked for, as an invalidation leaves him (remote-actors.ts).
  async function invalidated(t: Setup, bob: TestActor): Promise<string> {
    const id = await followed(t, bob);
    await sql(t.store, "DELETE FROM collection_syncs");
    await sql(t.store, "UPDATE accounts SET username = '! ' || id WHERE id = ?", id);
    await sql(t.store, "INSERT INTO collection_syncs (account_id, due_at, refresh) VALUES (?, 0, 1)", id);
    t.web.fetched.length = 0;
    return id;
  }

  const account = async (t: Setup, id: string) =>
    (
      await sql<{ username: string; domain: string; display_name: string }>(
        t.store,
        "SELECT username, domain, display_name FROM accounts WHERE id = ?",
        id,
      )
    )[0];

  it("renames an invalidated account once WebFinger confirms its claim, and then reads its collections", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    await sync(t);
    expect(await account(t, id)).toMatchObject({ username: "bob", domain: "mastodon.example" });
    expect(t.web.fetched.slice(0, 2)).toEqual([bob.uri, webfinger]);
    expect(t.web.fetched).toContain(featuredOf(bob));
  });

  it("fits one round with a redirect on each of its documents, as the module-load check requires", async () => {
    expect(partsFitRound(PART_DOCUMENTS, REQUEST_MAX_FETCHES)).toBe(true);
    // Fails the check (and the module's load) for a part of 5 documents.
    expect(partsFitRound({ ...PART_DOCUMENTS, document: 5 }, REQUEST_MAX_FETCHES)).toBe(false);
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    const answer = (subject: string) => ({
      subject,
      links: [{ rel: "self", type: "application/activity+json", href: bob.uri }],
    });
    const hop = (url: string) => (url.includes("?") ? `${url}&hop=1` : `${url}/hop`);
    const other = webfingerUrl("bob", "else.example");
    t.web.serve(hop(bob.uri), bob.document);
    t.web.serve(hop(webfinger), answer("acct:bob@else.example"), "application/jrd+json");
    t.web.serve(hop(other), answer("acct:bob@else.example"), "application/jrd+json");
    for (const url of [bob.uri, webfinger, other]) {
      t.web.redirect(url, hop(url));
    }
    await sync(t);
    expect(await account(t, id)).toMatchObject({ username: "bob", domain: "else.example" });
    expect(t.web.fetched.slice(0, 6)).toEqual([bob.uri, hop(bob.uri), webfinger, hop(webfinger), other, hop(other)]);
  });

  it("ends the part with the handle still invalidated when WebFinger refuses the claim, storing the rest", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    t.web.serve(bob.uri, { ...bob.document, name: "renamed" });
    t.web.fail(webfinger, 404);
    await sync(t);
    expect(await account(t, id)).toMatchObject({ username: `! ${id}`, display_name: "renamed" });
    expect(t.web.fetched.filter((url) => url === bob.uri || url === webfinger)).toEqual([bob.uri, webfinger]);
  });

  // More statuses of the account than one purge batch removes, so a deletion is still running after its first batch;
  // returns the first one's id.
  async function seedStatuses(t: Setup, id: string): Promise<string> {
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
			INSERT INTO statuses (id, uri, account_id, visibility, published_at)
			SELECT printf('3%017d', i), ?2 || '/seeded/' || i, ?3, 'public', '2026-10-01T00:00:00.000Z' FROM n`,
      PURGE_BATCH * 2 + 1,
      MASTODON,
      id,
    );
    return `3${"1".padStart(17, "0")}`;
  }

  // The account and one of its statuses, as the API answers them: 200 while shown, 404 once its deletion started.
  const shown = async (t: Setup, id: string, statusId: string) => [
    (await t.api(`/api/v1/accounts/${id}`)).status,
    (await t.api(`/api/v1/statuses/${statusId}`)).status,
  ];

  it("ends the part with the handle still invalidated when the document is gone", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    const statusId = await seedStatuses(t, id);
    t.web.fail(bob.uri, 404);
    await sync(t);
    expect(await account(t, id)).toMatchObject({ username: `! ${id}` });
    expect(t.web.fetched.filter((url) => url === bob.uri)).toHaveLength(1);
    expect(t.web.fetched).not.toContain(webfinger);
    // A 404 deletes nothing.
    expect(await shown(t, id, statusId)).toEqual([200, 200]);
  });

  // A 410 at the account's own URI deletes it, as any fetch of a stored actor does (federation/actor-gone.ts), under
  // the revision read at the claim; the round answers that the purge has a batch left, which asks for another round.
  it("deletes the account when its own URI answers 410", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    const statusId = await seedStatuses(t, id);
    t.web.fail(bob.uri, 410);
    expect(await syncCollections(t.env, deps(t))).toBe(true);
    expect(t.web.fetched).toEqual([bob.uri]);
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
    expect(await shown(t, id, statusId)).toEqual([404, 404]);
  });

  // The purge a 410 settlement started commits with it; the round's next call throws (keptOnThrow).
  it("keeps the purge a 410 settlement started when the next call throws", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    const statusId = await seedStatuses(t, id);
    t.web.fail(bob.uri, 410);
    await keptOnThrow(t, "actorGone", "completeDocumentRefresh");
    expect(await shown(t, id, statusId)).toEqual([404, 404]);
  });

  // The safe loader follows a same-origin redirect: the 410 at its end is not the account URI's own.
  it("deletes nothing when the 410 ends a redirect", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    const statusId = await seedStatuses(t, id);
    t.web.redirect(bob.uri, `${MASTODON}/retired`);
    t.web.fail(`${MASTODON}/retired`, 410);
    await sync(t);
    expect(t.web.fetched.slice(0, 2)).toEqual([bob.uri, `${MASTODON}/retired`]);
    expect(await account(t, id)).toMatchObject({ username: `! ${id}` });
    expect(await shown(t, id, statusId)).toEqual([200, 200]);
  });

  it("retries a failure that may pass, for MAX_SYNC_ATTEMPTS claims, and then gives the part up", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    t.web.fail(webfinger, 503);
    for (let round = 0; round <= MAX_SYNC_ATTEMPTS + 1; round++) {
      await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
      await syncCollections(t.env, deps(t));
    }
    expect(t.web.fetched.filter((url) => url === webfinger)).toHaveLength(MAX_SYNC_ATTEMPTS);
    expect(await account(t, id)).toMatchObject({ username: `! ${id}` });
    expect(await rows(t, "collection_syncs")).toEqual([{ n: 0 }]);
  });

  // As 0096_remote_handles and the cutover's conversion ask for it: on a sync whose collections are read through.
  it("keeps a refresh asked of a sync read through until its part ends, past a failure that may pass", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    await sql(t.store, "UPDATE collection_syncs SET read_through = generation");
    t.web.fail(webfinger, 503);
    await syncCollections(t.env, deps(t));
    expect(await sql(t.store, "SELECT refresh FROM collection_syncs")).toEqual([{ refresh: 1 }]);
    serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
    await sql(t.store, "UPDATE collection_syncs SET due_at = ?", NOW);
    await sync(t);
    expect(await account(t, id)).toMatchObject({ username: "bob" });
  });

  it("skips the part for an account whose handle is not invalidated any more", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const id = await invalidated(t, bob);
    await sql(t.store, "UPDATE accounts SET username = 'bob' WHERE id = ?", id);
    await sync(t);
    expect(t.web.fetched).not.toContain(bob.uri);
    expect(t.web.fetched).not.toContain(webfinger);
    expect(t.web.fetched).toContain(featuredOf(bob));
  });
});

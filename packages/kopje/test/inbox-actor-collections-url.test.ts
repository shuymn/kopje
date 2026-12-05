import jsonld from "jsonld/dist/jsonld.esm.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KEY_REFRESH_MS } from "../src/domain/inbox";
import { processInbox } from "../src/federation/inbox";
import { ldSignedReading } from "../src/federation/ld-signed-body";
import { sql } from "./api-helpers";
import { inboxDeps, NOW } from "./app-helpers";
import {
  ACCEPTED,
  collection,
  collectionRows,
  COLLECTIONS_ONLY,
  featuredOwner,
  featureRequest,
  localRows,
  serveListing,
  storedOwner,
  syncAll,
} from "./featured-collection-helpers";
import corpus from "./fixtures/ld-signed/corpus.json";
import { LOCAL, mastodonActor, signedInit, type TestActor } from "./inbox-helpers";
import { ALICE, ALICE_URI, AS, nextId, type Setup, setup } from "./inbox-status-helpers";
import { jsonValues } from "./ld-compaction";

// The collections URL an LD-signed Update(Person) leaves undefined in its context (docs/mastodon-deviations.md,
// "Reading inbound activities"): Mastodon before 4.6.12 and 4.7.6 writes featuredCollections in an actor's document
// with no definition, so Mastodon 4.7.7 reads it, compacted, as a blank node's name and clears the account's
// collections URL. Kopje reads the body so too, and keeps the URL it has: the stored one, or the one in the actor's
// document the same request fetched (federation/inbound.ts keepingCollections, domain/remote-actors.ts
// upsertEmbeddedActor). Every other value clears or replaces it as the body gives it.

type Json = Record<string, unknown>;
type Owner = TestActor & { featuredCollections: string };

const contextOf = (sender: string) =>
  corpus.find((entry) => entry.sender === sender && entry.name === "Update(Person)")!.received["@context"];
// Mastodon 4.7.5's actor context, which leaves featuredCollections undefined, and 4.7.7's, which defines it.
const OLD_CONTEXT = contextOf("mastodon-4.7.5");
const NEW_CONTEXT = contextOf("mastodon-4.7.7");

const SIGNATURE = {
  type: "RsaSignature2017",
  creator: "",
  created: "2026-12-01T00:00:00Z",
  signatureValue: "placeholder-signature-value",
};

// The members of `json` not given undefined.
const withoutUndefined = (json: Json): Json =>
  Object.fromEntries(Object.entries(json).filter(([, value]) => value !== undefined));

// The owner's Update(Person) of its served document changed by `change` (a member given undefined left out), under
// `context`, LD-signed unless `signed` is false. The embedded document carries no context of its own, as Mastodon
// sends it.
function updateOf(owner: Pick<TestActor, "uri" | "document">, context: unknown, change: Json, signed = true): Json {
  const { "@context": _, ...document } = owner.document;
  const object = withoutUndefined({ ...document, ...change });
  return {
    "@context": context,
    id: `${owner.uri}#updates/${nextId()}`,
    type: "Update",
    actor: owner.uri,
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    object,
    ...(signed ? { signature: { ...SIGNATURE, creator: `${owner.uri}#main-key` } } : {}),
  };
}

// An actor only the reader sees: its uri and a bare Person document.
const readerOwner = (uri: string) => ({ uri, document: { id: uri, type: "Person" } });

const stored = async (t: Setup, owner: TestActor) =>
  JSON.parse(
    (await sql<{ raw: string }>(t.store, "SELECT raw FROM accounts WHERE uri = ?", owner.uri))[0]!.raw,
  ) as Json;
const displayName = async (t: Setup, owner: TestActor) =>
  (await sql<{ display_name: string }>(t.store, "SELECT display_name FROM accounts WHERE uri = ?", owner.uri))[0]!
    .display_name;

// An owner stored from its fetched document, which names `R` (its featuredCollections), with no collection.
async function ownerWorld(username: string): Promise<{ t: Setup; owner: Owner; R: string }> {
  const t = await setup();
  const owner = await featuredOwner(t.web, username, COLLECTIONS_ONLY);
  await storedOwner(t, owner);
  expect((await stored(t, owner)).featuredCollections).toBe(owner.featuredCollections);
  t.web.fetched.length = 0;
  return { t, owner, R: owner.featuredCollections };
}

// The owner's keys stored a day ago: its next activity fetches its document for its key.
const expire = (t: Setup, owner: TestActor) =>
  sql(
    t.store,
    "UPDATE remote_keys SET fetched_at = ? WHERE account_id = (SELECT id FROM accounts WHERE uri = ?)",
    NOW - KEY_REFRESH_MS,
    owner.uri,
  );

describe("the reading's report of a featuredCollections left undefined (Q4)", () => {
  const uri = "https://mastodon.example/users/reader";
  const owner = readerOwner(uri);
  const E = `${owner.uri}/featured_collections`;
  const object = (update: Json) => update.object as Json;

  it("reports the received value only where the rename comes from the context leaving the name undefined", async () => {
    const old = await ldSignedReading(updateOf(owner, OLD_CONTEXT, { featuredCollections: E }));
    expect(old?.undefinedCollections).toEqual({ received: E });
    expect(object(old!.body)).toEqual({ id: uri, type: "Person", "_:featuredCollections": E });
    // Defined: kept under its name, nothing reported.
    const defined = await ldSignedReading(updateOf(owner, NEW_CONTEXT, { featuredCollections: E }));
    expect(object(defined!.body).featuredCollections).toBe(E);
    expect(defined).not.toHaveProperty("undefinedCollections");
    // Defined otherwise (untyped, under the rules but the senders' shapes): renamed by that definition, not reported.
    const otherwise = [
      ...(OLD_CONTEXT as unknown[]),
      { featuredCollections: { "@id": "https://w3id.org/fep/7aa9#featuredCollections" } },
    ];
    const renamed = await ldSignedReading(updateOf(owner, otherwise, { featuredCollections: E }), {
      senderShapes: false,
    });
    expect(object(renamed!.body)).toEqual({ id: uri, type: "Person", "_:featuredCollections": E });
    expect(renamed).not.toHaveProperty("undefinedCollections");
  });
});

describe("an LD-signed Update(Person) whose context leaves featuredCollections undefined (Q4)", () => {
  it("keeps the stored collections URL, never the received one, and applies the rest of the profile", async () => {
    const { t, owner, R } = await ownerWorld("q4keep");
    const E = `${owner.uri}/featured_collections_embedded`;
    const update = updateOf(owner, OLD_CONTEXT, { name: "renamed", featuredCollections: E });
    expect(await t.post(owner, update)).toBe(202);
    const raw = await stored(t, owner);
    expect(raw.featuredCollections).toBe(R);
    expect(raw).not.toHaveProperty("_:featuredCollections");
    expect(JSON.stringify(raw)).not.toContain(E);
    expect(await displayName(t, owner)).toBe("renamed");
    // Nothing was fetched: the key was fresh.
    expect(t.web.fetched).toEqual([]);
  });

  it("keeps it the same at a spooled request's replay", async () => {
    const { t, owner, R } = await ownerWorld("q4replay");
    const update = updateOf(owner, OLD_CONTEXT, { name: "replayed", featuredCollections: `${owner.uri}/embedded` });
    const init = await signedInit(owner, "/inbox", update, { at: NOW });
    const request = {
      url: `${LOCAL}/inbox`,
      method: "POST",
      headers: [...new Headers(init.headers)],
      body: new TextEncoder().encode(init.body as string),
      receivedAt: NOW,
    };
    expect(
      await processInbox(
        t.env,
        inboxDeps(() => t.store, t.web.loader),
        request,
        "replay",
      ),
    ).toMatchObject({ status: 202, reason: "actor-updated" });
    expect((await stored(t, owner)).featuredCollections).toBe(R);
    expect(await displayName(t, owner)).toBe("replayed");
  });

  it("stores no collections URL where none was stored", async () => {
    const t = await setup();
    const owner = await featuredOwner(t.web, "q4none", { ...COLLECTIONS_ONLY, featuredCollections: undefined });
    await storedOwner(t, owner);
    expect(await stored(t, owner)).not.toHaveProperty("featuredCollections");
    const E = `${owner.uri}/featured_collections_embedded`;
    expect(await t.post(owner, updateOf(owner, OLD_CONTEXT, { name: "renamed", featuredCollections: E }))).toBe(202);
    const raw = await stored(t, owner);
    expect(raw).not.toHaveProperty("featuredCollections");
    expect(raw).not.toHaveProperty("_:featuredCollections");
    expect(await displayName(t, owner)).toBe("renamed");
  });

  // Only a received value that names a collection is kept over: null, an omission and a value that names none clear
  // the URL, as Mastodon's reading does and as every other Update does.
  it.each([
    ["null", null],
    ["omitted", undefined],
    ["a number", 42],
    ["an empty string", ""],
    ["a relative reference", "featured_collections"],
  ])("clears the stored URL for a featuredCollections given as %s", async (_, value) => {
    const { t, owner } = await ownerWorld(`q4clear${nextId()}`);
    expect(await t.post(owner, updateOf(owner, OLD_CONTEXT, { name: "renamed", featuredCollections: value }))).toBe(
      202,
    );
    expect(await stored(t, owner)).not.toHaveProperty("featuredCollections");
    expect(await displayName(t, owner)).toBe("renamed");
  });

  it("adopts a featuredCollections the context defines (Mastodon 4.6.12, 4.7.6 and later)", async () => {
    const { t, owner } = await ownerWorld("q4defined");
    const R2 = `${owner.uri}/featured_collections_2`;
    expect(await t.post(owner, updateOf(owner, NEW_CONTEXT, { featuredCollections: R2 }))).toBe(202);
    expect((await stored(t, owner)).featuredCollections).toBe(R2);
    // And a defined one removed clears it.
    expect(await t.post(owner, updateOf(owner, NEW_CONTEXT, { featuredCollections: undefined }))).toBe(202);
    expect(await stored(t, owner)).not.toHaveProperty("featuredCollections");
  });

  // Only the LD-signed reading marks the rename: an unsigned body is read as received, and its literal
  // `_:featuredCollections` names no collections URL.
  it("clears the URL for an unsigned body with a literal _:featuredCollections", async () => {
    const { t, owner } = await ownerWorld("q4unsigned");
    const E = `${owner.uri}/featured_collections_embedded`;
    const update = updateOf(
      owner,
      OLD_CONTEXT,
      { featuredCollections: undefined, "_:featuredCollections": E, name: "renamed" },
      false,
    );
    expect(await t.post(owner, update)).toBe(202);
    const raw = await stored(t, owner);
    expect(raw).not.toHaveProperty("featuredCollections");
    expect(raw["_:featuredCollections"]).toBe(E);
    expect(await displayName(t, owner)).toBe("renamed");
  });

  it("is corrected by the next fetched document the account stores", async () => {
    const { t, owner } = await ownerWorld("q4fetched");
    const E = `${owner.uri}/featured_collections_embedded`;
    expect(await t.post(owner, updateOf(owner, OLD_CONTEXT, { featuredCollections: E }))).toBe(202);
    const F = `${owner.uri}/featured_collections_fetched`;
    t.web.serve(owner.uri, { ...(owner.document as Json), featuredCollections: F, name: "fetched" });
    // An Update that embeds no actor: its document is fetched and stored.
    const byReference = { "@context": AS, id: `${owner.uri}#updates/${nextId()}`, type: "Update", actor: owner.uri };
    expect(await t.post(owner, { ...byReference, object: owner.uri })).toBe(202);
    expect((await stored(t, owner)).featuredCollections).toBe(F);
    expect(await displayName(t, owner)).toBe("fetched");
  });
});

// A stale key: the same request fetched and validated the actor's document, whose featuredCollections (or its
// absence) the profile takes over the stored one; the embedded profile's other members are stored.
describe("an LD-signed Update(Person) of that form signed with a key that needs a fetch (Q4)", () => {
  it.each([
    ["names another URL", "fetched", (owner: Owner) => `${owner.uri}/featured_collections_fetched`],
    ["names the stored URL", "stored", (owner: Owner) => owner.featuredCollections],
    ["names none", "none", () => undefined],
  ])("takes the fetched document's when it %s", async (_, label, fetchedUrl) => {
    const { t, owner, R } = await ownerWorld(`q4stale${label}`);
    const F = fetchedUrl(owner);
    const E = `${owner.uri}/featured_collections_embedded`;
    expect(new Set([R, E, F].filter((url) => url !== undefined)).size).toBe(F === undefined || F === R ? 2 : 3);
    await expire(t, owner);
    t.web.serve(owner.uri, withoutUndefined({ ...owner.document, name: "served", featuredCollections: F }));
    expect(await t.post(owner, updateOf(owner, OLD_CONTEXT, { name: "embedded", featuredCollections: E }))).toBe(202);
    expect(t.web.fetched.filter((url) => url === owner.uri)).toHaveLength(1);
    const raw = await stored(t, owner);
    if (F === undefined) {
      expect(raw).not.toHaveProperty("featuredCollections");
    } else {
      expect(raw.featuredCollections).toBe(F);
    }
    expect(raw).not.toHaveProperty("_:featuredCollections");
    expect(await displayName(t, owner)).toBe("embedded");
  });
});

// Mastodon 4.7.7 ignores an owner's root-targeted Add or Remove of a collection until it stores the URL again; Kopje,
// which kept it, applies them, so a removed collection holding a local member's row does not stay on her account
// (deleteUnlisted keeps such a collection on a later read).
describe("an owner's Add and Remove of a collection after an Update(Person) of that form (Q4)", () => {
  it("applies both to the featuredCollections root, a collection holding a local member included", async () => {
    const t = await setup();
    await sql(t.store, "UPDATE accounts SET discoverable = 1 WHERE id = ?", ALICE);
    const owner = await featuredOwner(t.web, "q4root", COLLECTIONS_ONLY);
    const listed = collection(owner, []);
    serveListing(t.web, owner, listed);
    await storedOwner(t, owner);
    await syncAll(t);
    expect(await t.post(owner, featureRequest(owner, ALICE_URI, listed.id))).toBe(202);
    expect(await localRows(t, ALICE)).toMatchObject([{ state: ACCEPTED }]);

    const E = `${owner.uri}/featured_collections_embedded`;
    expect(await t.post(owner, updateOf(owner, OLD_CONTEXT, { featuredCollections: E }))).toBe(202);

    const root = owner.featuredCollections;
    const added = collection(owner, []);
    const addOrRemove = (type: "Add" | "Remove", object: unknown) => ({
      "@context": AS,
      type,
      actor: owner.uri,
      target: root,
      object,
    });
    expect(await t.post(owner, addOrRemove("Add", added))).toBe(202);
    expect((await collectionRows(t)).map((row) => row.uri).toSorted()).toEqual([listed.id, added.id].toSorted());
    expect(await t.post(owner, addOrRemove("Remove", listed.id))).toBe(202);
    expect((await collectionRows(t)).map((row) => row.uri)).toEqual([added.id]);
    expect(await localRows(t, ALICE)).toEqual([]);
  });
});

// Mastodon checks its JSON-LD limits again on the compaction, which writes full_context for the body's context: an
// Update(Person) of that form within 1,000 values as received may pass them once compacted, and Mastodon then reads it
// as received, its featuredCollections included (compactedPastLimits). Mastodon 4.7.5's Update(Person) of the corpus
// with 829 more recipients compacts, under Mastodon 4.7.7's own code, to 1,000 values, and with 830 to 1,001 (measured
// with compact-offline.rb, json_ld_helper.rb's check_jsonld_limits!).
describe("an Update(Person) of that form at Mastodon's limit once compacted (Q4)", () => {
  const sent = corpus.find((entry) => entry.sender === "mastodon-4.7.5" && entry.name === "Update(Person)")!
    .received as Json;
  const uri = sent.actor as string;
  const received = (sent.object as Json).featuredCollections as string;

  it.each([
    [829, "keeps the stored URL where the compaction stays within the limit", false],
    [830, "takes the received URL where Mastodon reads the body as received", true],
  ])("with %i more recipients: %s", async (recipients, _, asReceived) => {
    const t = await setup();
    const R = `${uri}/featured_collections_stored`;
    const owner = await mastodonActor(t.web, "alice", {
      uri,
      extra: { featuredCollections: R, webfinger: "alice@mastodon.example" },
    });
    await storedOwner(t, owner);
    const update = {
      ...structuredClone(sent),
      id: `${uri}#updates/${nextId()}`,
      cc: Array.from({ length: recipients }, (_, n) => `https://mastodon.example/users/r${n}`),
    };
    expect(jsonValues(update)).toBeLessThanOrEqual(1_000);
    expect(await t.post(owner, update)).toBe(202);
    const raw = await stored(t, owner);
    expect(raw.featuredCollections).toBe(asReceived ? received : R);
    expect(raw).not.toHaveProperty("_:featuredCollections");
    expect(await displayName(t, owner)).toBe("Alice :kopje:");
  });
});

// The compaction compactedPastLimits runs (jsonld.compact) before any signature is verified: only for an actor's
// Update of itself that names a collection under a context leaving featuredCollections undefined, and only within
// PROOF_CONTEXT_LIMIT's 32 contexts (each URL or object of a @context, each type, each value under a key whose
// definition carries a context), as a proof's expansion.
describe("the compaction of an Update(Person) of that form before its signature is verified (Q4)", () => {
  const uri = "https://mastodon.example/users/bounded";
  const owner = readerOwner(uri);
  const E = `${uri}/featured_collections`;
  const compactions = () => vi.spyOn(jsonld, "compact");
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Fields as Mastodon sends them, each a typed node: one context each.
  const fields = (count: number) =>
    Array.from({ length: count }, (_, n) => ({ type: "PropertyValue", name: `field ${n}`, value: `value ${n}` }));

  // OLD_CONTEXT's four entries, the Update and the Person (6), and 26 fields make 32 contexts; 27 make 33.
  it.each([
    [26, 1],
    [27, 0],
  ])("with %i fields, compacts the body %i times", async (count, compacted) => {
    expect(OLD_CONTEXT).toHaveLength(4);
    const spy = compactions();
    const read = await ldSignedReading(
      updateOf(owner, OLD_CONTEXT, { featuredCollections: E, attachment: fields(count) }),
    );
    expect(spy).toHaveBeenCalledTimes(compacted);
    // Within the limits or not compacted, the body is read as named and the received URL reported, never adopted.
    expect(read?.undefinedCollections).toEqual({ received: E });
  });

  // Ten chains of fourteen nodes under `service`, each typed with the three types the data-integrity, Multikey and
  // CID contexts give a context of their own, under those contexts: within 1,000 values, past the 32 contexts.
  it("does not compact a body of nested scoped types and contexts, and keeps the stored URL", async () => {
    const types = ["DataIntegrityProof", "Multikey", "JsonWebKey"];
    const chain = (depth: number): Json => (depth === 1 ? { type: types } : { service: chain(depth - 1), type: types });
    const context = [
      OLD_CONTEXT[0],
      "https://www.w3.org/ns/did/v1",
      "https://www.w3.org/ns/cid/v1",
      "https://w3id.org/security/data-integrity/v2",
      "https://w3id.org/security/multikey/v1",
      ...(OLD_CONTEXT as unknown[]).slice(1),
    ];
    const update = updateOf(owner, context, {
      featuredCollections: E,
      service: Array.from({ length: 10 }, () => chain(14)),
    });
    expect(jsonValues(update)).toBeLessThanOrEqual(1_000);
    const spy = compactions();
    const read = await ldSignedReading(update);
    expect(spy).not.toHaveBeenCalled();
    expect(read?.undefinedCollections).toEqual({ received: E });
    expect(object(read!.body)).not.toHaveProperty("featuredCollections");
  });

  const object = (body: Json) => body.object as Json;
  const recipients = Array.from({ length: 850 }, (_, n) => `https://mastodon.example/users/r${n}`);

  // Activities whose embedded object names featuredCollections under that context, with 850 recipients (past 1,000
  // values once compacted), that are no actor's Update of itself naming a collection: read as named, as they were
  // before the collections URL was kept, with nothing reported and no compaction.
  it.each([
    ["a Create(Note)", { type: "Create", object: { id: `${uri}/statuses/1`, type: "Note", featuredCollections: E } }],
    [
      "a Create(Note) naming null",
      { type: "Create", object: { id: `${uri}/statuses/1`, type: "Note", featuredCollections: null } },
    ],
    ["a Create of the actor's Person", { type: "Create", object: { id: uri, type: "Person", featuredCollections: E } }],
    [
      "an Update of the actor's id typed Note",
      { type: "Update", object: { id: uri, type: "Note", featuredCollections: E } },
    ],
    ["an Update(Note)", { type: "Update", object: { id: `${uri}/statuses/1`, type: "Note", featuredCollections: E } }],
    [
      "an Update of another actor",
      { type: "Update", object: { id: `${uri}-other`, type: "Person", featuredCollections: E } },
    ],
    [
      "an Update(Person) naming null",
      { type: "Update", object: { id: uri, type: "Person", featuredCollections: null } },
    ],
    [
      "an Update(Person) naming a number",
      { type: "Update", object: { id: uri, type: "Person", featuredCollections: 1 } },
    ],
  ])("reads %s as named", async (_, change) => {
    const activity = { ...updateOf(owner, OLD_CONTEXT, {}), ...change, cc: recipients };
    expect(jsonValues(activity)).toBeLessThanOrEqual(1_000);
    const spy = compactions();
    const read = await ldSignedReading(activity);
    expect(spy).not.toHaveBeenCalled();
    expect(read).not.toHaveProperty("undefinedCollections");
    expect(object(read!.body)).toHaveProperty("_:featuredCollections");
    expect(object(read!.body)).not.toHaveProperty("featuredCollections");
  });
});

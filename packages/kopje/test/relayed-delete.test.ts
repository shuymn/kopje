import { signJsonLd } from "@fedify/fedify";
import { describe, expect, it } from "vitest";

import { forwardSubject } from "../src/domain/deliveries";
import { processInbox } from "../src/federation/inbox";
import { DOCUMENT_BODY_LIMIT } from "../src/federation/loader";
import { actorProjection } from "../src/federation/remote-actor";
import type { StoreStub } from "../src/platform/store-client";
import { deepest, observeHandOff, SCOPED } from "./actor-witness";
import { bearer, settle, sql } from "./api-helpers";
import { countingStore, harness, inboxDeps, NOW, offline } from "./app-helpers";
import {
  fepActor,
  forwardedContextWithout,
  MASTODON_46_FORWARDED_CONTEXT,
  MASTODON_47_FORWARDED_CONTEXT,
  MASTODON_477_FORWARDED_CONTEXT,
  MASTODON_4613_FORWARDED_CONTEXT,
  mastodon47Actor,
  mastodon47Signed,
  mastodon50Reforwarded,
  mastodonDelete,
  mastodonForwarded,
  mastodonForwardedActivity,
  mastodonSigned,
  signTime,
} from "./author-proof-helpers";
import { fixtureKeyGen, LEGACY_EMPTY_KEK, seedLocalAccount, setDomain } from "./federation-helpers";
import { BOB_BLOCK, type Form, FORMS, type Retraction, retraction } from "./fixtures/ld-signed/retractions.mjs";
import { RSA_2048_PEM } from "./fixtures/witness-keys";
import { BUILD, claimAndSettle, migratedStore } from "./helpers";
import { loggedRefusals, mastodonActor, RemoteWeb, serveOwnHandle, signedInit, type TestActor } from "./inbox-helpers";
import {
  ALICE,
  ALICE_URI,
  announce,
  AS,
  create,
  followed,
  mastodonNote,
  nextId,
  PUBLIC,
  setup,
  type Setup,
  token,
  update,
} from "./inbox-status-helpers";
import { ML_DSA_44_MULTIBASE } from "./key-forms-helpers";
import { contexts } from "./quote-helpers";

// ID-1, VIS-3: a status's Delete that another server relays (its HTTP signer is not its actor), carrying the author's
// own proof, is applied as the author's Delete of a public or unlisted original whose stored author is the proof's
// author and whose uri has the author's origin (federation/inbound.ts relayed, domain/inbox.ts relayedDelete); any
// other relayed status Delete changes nothing.

const RELAY = "https://relay.example";
const FANS = "https://fans.example";
const SECURITY = "https://w3id.org/security/v1";
const AP = { headers: { accept: "application/activity+json" } };

type Json = Record<string, unknown>;

// alice follows bob and erin (mastodon.example), so their statuses are stored; carol (fans.example) follows alice;
// dan (relay.example) relays.
async function world() {
  const t = await setup();
  const bob = await mastodonActor(t.web, "bob");
  const erin = await mastodonActor(t.web, "erin", { key: 2 });
  await followed(t, bob);
  await followed(t, erin);
  const carol = await mastodonActor(t.web, "carol", { origin: FANS, key: 3 });
  const follow = { "@context": AS, id: `${carol.uri}#follows/${nextId()}`, type: "Follow", actor: carol.uri };
  expect(await t.post(carol, { ...follow, object: ALICE_URI })).toBe(202);
  const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
  return { t, bob, erin, carol, dan };
}

const FOLLOWERS_ONLY = (actor: TestActor) => ({ to: [`${actor.uri}/followers`], cc: [] });
const UNLISTED = (actor: TestActor) => ({ to: [`${actor.uri}/followers`], cc: [PUBLIC] });

// `actor`'s Note (public unless `extra` says otherwise), delivered and stored.
async function note(t: Setup, actor: TestActor, extra: Json = {}): Promise<{ uri: string; id: string }> {
  const n = mastodonNote(actor, extra);
  expect(await t.post(actor, create(actor, n))).toBe(202);
  return { uri: n.id, id: await statusId(t.store, n.id) };
}

async function statusId(store: StoreStub, uri: string): Promise<string> {
  return (await sql<{ id: string }>(store, "SELECT id FROM statuses WHERE uri = ?", uri))[0]!.id;
}

// The stored status of `uri` as a reader sees it: absent, or its visibility and whether its removal has begun.
async function stored(store: StoreStub, uri: string) {
  const [row] = await sql<{ visibility: string; withdrawn: number }>(
    store,
    "SELECT visibility, withdrawn FROM statuses WHERE uri = ?",
    uri,
  );
  return row ?? null;
}

// The Delete of `uri` as Mastodon's ActivityPub::DeleteSerializer writes it, unsigned, its id made distinct.
function deletion(actor: TestActor, uri: string): Json {
  return mastodonDelete(actor, uri, `${uri}#delete-${nextId()}`);
}

// An RsaSignature2017 as Mastodon's always_sign writes it (LinkedDataSignature#sign!), by `signer`'s key.
const ldSigned = mastodonSigned;

// A Delete naming `object` by its uri alone, in the form Kopje signs a stamp's (activities.ts stampDeleteActivity, by
// Fedify's signJsonLd as federation/ld-sign.ts signs it), by `signer`'s key.
async function idOnly(signer: TestActor, object: string): Promise<Json> {
  const body = {
    "@context": [AS, SECURITY],
    id: `${object}#delete-${nextId()}`,
    type: "Delete",
    actor: signer.uri,
    to: [PUBLIC],
    object,
  };
  return signJsonLd(body, signer.privateKey, new URL(signer.keyId), { contextLoader: contexts });
}

// What a status Delete leaves once its jobs settle: the status, the streaming deletes, the retractions of it (its
// author's and recordDeletedObject's), the Deletes and Undos recorded (each by its owner, immutable or not), and alice's
// boosts.
async function effects(t: Setup, uri: string) {
  await settle(t.store);
  const [counts] = await sql<{ statuses: number; streamed: number; retractions: number; boosts: number }>(
    t.store,
    `SELECT (SELECT count(*) FROM statuses WHERE uri = ?1) AS statuses,
			(SELECT count(*) FROM stream_events WHERE kind = 'delete') AS streamed,
			(SELECT count(*) FROM inbound_retractions WHERE target_uri = ?1) AS retractions,
			(SELECT count(*) FROM statuses WHERE account_id = ?2 AND reblog_of_id IS NOT NULL) AS boosts`,
    uri,
    ALICE,
  );
  const outbound = await sql<{ account_id: string; type: string; immutable: number | null }>(
    t.store,
    `SELECT account_id, json_extract(body, '$.activity.type') AS type, json_extract(body, '$.immutable') AS immutable
		FROM outbound_activities WHERE json_extract(body, '$.activity.type') IN ('Delete', 'Undo') ORDER BY id`,
  );
  return { ...counts, outbound };
}

// `body`, relayed by dan while bob's document has changed since it was stored (a new name), is dropped: 202, `reason`
// logged once (none where the body is ignored before any check), the status as it was, no retraction of it recorded,
// and bob's stored document unchanged.
async function dropped(t: Setup, bob: TestActor, dan: TestActor, body: Json, uri: string, reason: string | undefined) {
  const author = "SELECT display_name, raw, fetched_at, document_revision FROM accounts WHERE uri = ?";
  const before = await sql(t.store, author, bob.uri);
  t.web.serve(bob.uri, { ...bob.document, name: "renamed" });
  const { status, refused } = await loggedRefusals(() => t.post(dan, body));
  expect(status).toBe(202);
  expect(refused).toEqual(reason === undefined ? [] : [[{ event: "kopje.inbox.refused", status: 202, reason }]]);
  expect(await stored(t.store, uri)).toEqual({ visibility: "public", withdrawn: 0 });
  expect(await sql(t.store, "SELECT count(*) AS n FROM inbound_retractions WHERE target_uri = ?", uri)).toEqual([
    { n: 0 },
  ]);
  expect(await sql(t.store, author, bob.uri)).toEqual(before);
}

// alice's boost of `id` through the API, and a listener on her user stream (so a status's removal streams, R32).
async function boostAndListen(t: Setup, id: string): Promise<void> {
  const boosted = await t.request(`/api/v1/statuses/${id}/reblog`, bearer(t.tokens.alice, { method: "POST" }));
  expect(boosted.status).toBe(200);
  await sql(t.store, "INSERT INTO stream_subscriptions (account_id, stream_key, sockets) VALUES (?, 'user', 1)", ALICE);
}

// RES-2, §7.2 (c): the proof's actor document, fetched in the request, is read by its projection
// (remote-actor.ts actorProjection): its first MAX_PUBLIC_KEYS legacy keys, no context it names applied.
describe("a relayed Delete whose author's document is read at the bounds (RES-2, ID-1)", () => {
  const GENEROUS_MS = 1_000;

  it.each([
    ["applies a Delete proven by the first of eleven keys", 0, true],
    ["drops a Delete proven by the eleventh of eleven keys", 10, false],
  ])("%s, the author's alsoKnownAs a tree of scoped contexts", async (_name, index, applied) => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const other = await mastodonActor(new RemoteWeb(), "other", { key: 7 });
    const keyIds = Array.from({ length: 11 }, (_, i) => (i === 0 ? bob.keyId : `${bob.uri}#k${i}`));
    const context = [...(bob.document["@context"] as unknown[]), SCOPED];
    const document = deepest((alsoKnownAs): Json => ({
      ...bob.document,
      "@context": context,
      alsoKnownAs,
      publicKey: keyIds.map((id, i) => ({
        id,
        owner: bob.uri,
        publicKeyPem: i === 0 ? bob.pem : i === 10 ? other.pem : RSA_2048_PEM,
      })),
    }));
    expect(new TextEncoder().encode(JSON.stringify(document)).byteLength).toBeLessThanOrEqual(DOCUMENT_BODY_LIMIT);
    t.web.serve(bob.uri, document);
    const signer = index === 0 ? bob : { ...other, keyId: keyIds[index]! };
    const body = await ldSigned(deletion(bob, status.uri), signer);
    const handed = observeHandOff();
    const started = performance.now();
    let answered: { status: number; refused: unknown[][] };
    try {
      answered = await loggedRefusals(() => t.post(dan, body));
    } finally {
      handed.stop();
    }
    expect(performance.now() - started).toBeLessThan(GENEROUS_MS);
    expect(answered).toEqual({
      status: 202,
      refused: applied ? [] : [[{ event: "kopje.inbox.refused", status: 202, reason: "proof-invalid" }]],
    });
    // The proof's key was looked up in the projection of the document fetched in the request.
    expect(handed.seen.filter((h) => h.path === "authorProof")).toEqual([
      { path: "authorProof", url: signer.keyId, document: await actorProjection(document), contextUrl: null },
    ]);
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toEqual(applied ? null : { visibility: "public", withdrawn: 0 });
  });
});

describe("a relayed status Delete with the author's proof (ID-1)", () => {
  // fiona (mastodon.example), a Fedify-based author whose document lists an ML-DSA-44 Multikey beside her Ed25519 one,
  // followed by alice, and her stored status.
  async function fepAuthor() {
    const w = await world();
    const fiona = await fepActor(w.t.web, "fiona");
    const { uri } = fiona.actor;
    const document = {
      ...fiona.actor.document,
      assertionMethod: [
        ...[fiona.actor.document.assertionMethod].flat(),
        { id: `${uri}#mldsa-key`, type: "Multikey", controller: uri, publicKeyMultibase: ML_DSA_44_MULTIBASE },
      ],
    };
    w.t.web.serve(uri, document);
    await followed(w.t, fiona.actor);
    const status = await note(w.t, fiona.actor);
    return { ...w, fiona, status };
  }

  it("applies a Delete proven by an Ed25519 key its author lists beside an ML-DSA-44 key", async () => {
    const { t, dan, fiona, status } = await fepAuthor();
    const { status: answered, refused } = await loggedRefusals(async () =>
      t.post(dan, await fiona.fedify(`${status.uri}#delete`, status.uri)),
    );
    expect({ answered, refused }).toEqual({ answered: 202, refused: [] });
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toBeNull();
  });

  it("drops a Delete whose proof is mldsa44-jcs-2024", async () => {
    const { t, dan, fiona, status } = await fepAuthor();
    const signed = await fiona.fedify(`${status.uri}#delete`, status.uri);
    const proof = { ...(signed.proof as Json), cryptosuite: "mldsa44-jcs-2024" };
    const { status: answered, refused } = await loggedRefusals(() => t.post(dan, { ...signed, proof }));
    expect({ answered, refused }).toEqual({
      answered: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "proof-invalid" }]],
    });
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("applies a Mastodon-signed Delete of a public or unlisted status as the author's own, with its effects", async () => {
    for (const visibility of ["public", "unlisted"] as const) {
      // The same status, deleted by its author directly, and relayed by dan: the same effects.
      const results = [];
      for (const route of ["author", "relayed"] as const) {
        const { t, bob, dan } = await world();
        const status = await note(t, bob, visibility === "unlisted" ? UNLISTED(bob) : {});
        await boostAndListen(t, status.id);
        const signed = await ldSigned(deletion(bob, status.uri), bob);
        expect(await t.post(route === "author" ? bob : dan, signed)).toBe(202);
        results.push(await effects(t, status.uri));
      }
      const [own, relayed] = results;
      expect(relayed, visibility).toEqual(own);
      // Gone, streamed once, retracted, alice's boost withdrawn with its Undo, and the Delete forwarded through it.
      expect(own).toMatchObject({ statuses: 0, streamed: 1, retractions: 2, boosts: 0 });
      expect(own!.outbound).toEqual([
        { account_id: ALICE, type: "Delete", immutable: 1 },
        { account_id: ALICE, type: "Undo", immutable: null },
      ]);
    }
  }, 60_000);

  it("applies a status Delete a Mastodon 4.6, 4.7 or 5.0 forwards, its signature by 4.6's sign! or 4.7's (expires)", async () => {
    const under = (context: unknown) => (signed: Json) => Promise.resolve(mastodonForwarded(signed, context));
    const cases = [
      ["4.6 forward", mastodonSigned, under(MASTODON_46_FORWARDED_CONTEXT), false],
      ["4.6.13 forward", mastodonSigned, under(MASTODON_4613_FORWARDED_CONTEXT), false],
      ["4.7 forward", mastodonSigned, under(MASTODON_47_FORWARDED_CONTEXT), false],
      ["4.7 forward of a 4.7 signature", mastodon47Signed, under(MASTODON_47_FORWARDED_CONTEXT), false],
      ["4.7 forward of a 4.7 author's, its key #rsa-…", mastodon47Signed, under(MASTODON_47_FORWARDED_CONTEXT), true],
      ["4.7.7 forward of a 4.7 signature", mastodon47Signed, under(MASTODON_477_FORWARDED_CONTEXT), false],
      [
        "5.0 forward of a 4.7.7 forward",
        mastodon47Signed,
        (signed: Json) => mastodon50Reforwarded(mastodonForwarded(signed, MASTODON_477_FORWARDED_CONTEXT)),
        false,
      ],
    ] as const;
    for (const [name, sign, forward, author47] of cases) {
      const { t, bob, dan } = await world();
      // A 4.7 author, followed by alice; its documents and HTTP signatures name its #rsa- key.
      const author = author47 ? await mastodon47Actor(t.web, "ann", { key: 4 }) : bob;
      if (author47) {
        await followed(t, author);
      }
      const status = await note(t, author);
      await boostAndListen(t, status.id);
      const forwarded = await forward(await sign(deletion(author, status.uri), author));
      expect(await t.post(dan, forwarded), name).toBe(202);
      const after = await effects(t, status.uri);
      expect(after, name).toMatchObject({ statuses: 0, streamed: 1, retractions: 2, boosts: 0 });
      expect(after.outbound, name).toEqual([
        { account_id: ALICE, type: "Delete", immutable: 1 },
        { account_id: ALICE, type: "Undo", immutable: null },
      ]);
    }
  }, 60_000);

  it("applies a relayed Delete that names the status by its uri alone, in Kopje's id-only form", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    expect(await t.post(dan, await idOnly(bob, status.uri))).toBe(202);
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toBeNull();
  });

  it("applies a Kopje author's signed Delete, made on the real path, relayed by another server", async () => {
    // The author's Kopje: ann on author.example, followed by alice of kopje.test.
    const ANN = "300000000000000001";
    const ANN_URI = "https://author.example/ap/users/ann";
    const authorStore = await migratedStore();
    await setDomain(authorStore, "author.example");
    await seedLocalAccount(authorStore, "author.example", { id: ANN, username: "ann", key: LEGACY_EMPTY_KEK });
    const author = harness(authorStore, {}, BUILD, offline, () => NOW, "author.example");
    const annToken = await token(authorStore, ANN);
    await sql(
      authorStore,
      `INSERT INTO accounts (id, uri, username, domain, inbox_url, shared_inbox_url)
			VALUES ('400000000000000001', ?, 'alice', 'kopje.test', ?, 'https://kopje.test/inbox')`,
      ALICE_URI,
      `${ALICE_URI}/inbox`,
    );
    await sql(
      authorStore,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES ('400000000000000001', ?, 'accepted')",
      ANN,
    );
    const { t, dan } = await world();
    const document = await (await author.request("/ap/users/ann", AP)).json<Json>();
    t.web.serve(ANN_URI, document);
    serveOwnHandle(t.web, document);
    const ann: TestActor = {
      uri: ANN_URI,
      keyId: `${ANN_URI}#main-key`,
      privateKey: (await fixtureKeyGen()).privateKey,
      pem: LEGACY_EMPTY_KEK.pubkey,
      document,
    };
    await followed(t, ann);
    // Every activity ann's Kopje sends kopje.test, as sent: what its deliveries POST.
    const sent = async () => {
      await settle(authorStore);
      const bodies: { inbox: string; body: string }[] = [];
      for (let round = 0; round < 20; round++) {
        const { claim, sent: posted } = await claimAndSettle(authorStore, {
          now: NOW,
          leaseToken: `lease-${round}`,
          outcome: { kind: "delivered", status: 202 },
        });
        bodies.push(...posted);
        if (claim.deliveries.length === 0) {
          return bodies;
        }
      }
      throw new Error("the deliveries did not settle");
    };
    const posted = await author.request("/api/v1/statuses", {
      method: "POST",
      headers: { authorization: `Bearer ${annToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "relay me", visibility: "unlisted" }),
    });
    const status = await posted.json<{ id: string; uri: string }>();
    for (const { body } of await sent()) {
      expect(await t.post(ann, body)).toBe(202);
    }
    expect(await stored(t.store, status.uri)).toMatchObject({ visibility: "unlisted", withdrawn: 0 });
    const deleting = await author.request(`/api/v1/statuses/${status.id}`, bearer(annToken, { method: "DELETE" }));
    expect(deleting.status).toBe(200);
    const [delivered, ...more] = (await sent()).filter((s) => (JSON.parse(s.body) as Json).type === "Delete");
    expect(more).toEqual([]);
    // dan relays it, as received: kopje.test applies it as ann's.
    expect(await t.post(dan, delivered!.body)).toBe(202);
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toBeNull();
  }, 60_000);
});

// S4, P10 (§2.J of #1969): a Delete Fedify signs with both a proof and an LD signature, relayed as received (a
// Mastodon 5.0 forwards an author's own so) or without `signature` (as a 5.0 forwards a relay whose proof alone
// verifies), in each Fedify cohort: applied as the author's own, and forwarded through alice's boost without
// `signature`, which the verified proof does not cover.
describe("a relayed Delete Fedify signs with both a proof and an LD signature (ID-1)", () => {
  // fiona (mastodon.example), a Fedify author with an RSA and an Ed25519 key, followed by alice, who boosts her status.
  async function boostedFedify() {
    const w = await world();
    const fiona = await fepActor(w.t.web, "fiona");
    await followed(w.t, fiona.actor);
    const status = await note(w.t, fiona.actor);
    await boostAndListen(w.t, status.id);
    return { ...w, fiona, status };
  }

  const withoutSignature = ({ signature: _signature, ...rest }: Json): Json => rest;

  // The forms a relay carries: dual-signed with its LD signature altered (its value changed, its creator another
  // actor's), and the proof alone, each cohort's.
  async function relayedForm(fiona: Awaited<ReturnType<typeof fepActor>>, uri: string, form: string) {
    const both = await fiona.both(`${uri}#delete`, uri, { before246: form.startsWith("2.4.5") });
    if (form.endsWith("proof only")) {
      return withoutSignature(both);
    }
    const signature = both.signature as Json;
    const value = signature.signatureValue as string;
    return {
      ...both,
      signature: {
        ...signature,
        signatureValue: `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`,
        creator: `${RELAY}/users/dan#main-key`,
      },
    };
  }

  // The onward body of the forward recorded through alice's boost of `uri`.
  async function onward(t: Setup, uri: string): Promise<unknown[]> {
    const rows = await sql<{ body: string }>(
      t.store,
      "SELECT body FROM outbound_activities WHERE object_uri = ? ORDER BY id",
      forwardSubject(uri),
    );
    return rows.map((row) => (JSON.parse(row.body) as { activity: unknown }).activity);
  }

  const FORMS = ["2.4.6 dual-signed", "2.4.6 proof only", "2.4.5 dual-signed", "2.4.5 proof only"];

  it.each(FORMS)("applies the %s form and forwards it without signature, fetching the author once", async (form) => {
    const { t, dan, fiona, status } = await boostedFedify();
    const body = await relayedForm(fiona, status.uri, form);
    const fetched = t.web.fetched.length;
    expect(await loggedRefusals(() => t.post(dan, body))).toEqual({ status: 202, refused: [] });
    expect(t.web.fetched.slice(fetched).filter((url) => url === fiona.actor.uri)).toHaveLength(1);
    expect(await onward(t, status.uri)).toEqual([withoutSignature(body)]);
    const after = await effects(t, status.uri);
    expect(after).toMatchObject({ statuses: 0, streamed: 1, retractions: 2, boosts: 0 });
    expect(after.outbound).toEqual([
      { account_id: ALICE, type: "Delete", immutable: 1 },
      { account_id: ALICE, type: "Undo", immutable: null },
    ]);
  });

  it.each(FORMS)(
    "drops the %s form with a tampered proof, its LD signature made over the tampered body",
    async (form) => {
      const { t, dan, fiona, status } = await boostedFedify();
      const valid = await relayedForm(fiona, status.uri, form);
      const tampered = {
        ...withoutSignature(valid),
        proof: { ...(valid.proof as Json), created: "2026-11-14T00:00:00Z" },
      };
      const body = form.endsWith("proof only")
        ? tampered
        : await signJsonLd(tampered, fiona.actor.privateKey, new URL(fiona.actor.keyId), { contextLoader: contexts });
      await dropped(t, fiona.actor, dan, body, status.uri, "proof-invalid");
      expect(await onward(t, status.uri)).toEqual([]);
    },
  );

  it("applies the dual-signed form at a spooled replay, and forwards it without signature", async () => {
    const { t, dan, fiona, status } = await boostedFedify();
    const body = await relayedForm(fiona, status.uri, "2.4.6 dual-signed");
    const init = await signedInit(dan, "/inbox", body, { at: NOW });
    const request = {
      url: "https://kopje.test/inbox",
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
    ).toMatchObject({
      status: 202,
    });
    expect(await onward(t, status.uri)).toEqual([withoutSignature(body)]);
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toBeNull();
  });
});

describe("a relayed status Delete that does not meet every condition changes nothing (ID-1)", () => {
  it("refuses a relayed Delete of a status without the author's proof", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    expect(await t.post(dan, deletion(bob, status.uri))).toBe(202);
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it.each([
    ["a forged signature (another key under the author's key id)", "forged"],
    ["a proof by the relaying server's key", "relayer"],
    ["a proof covering another status", "tampered"],
    ["a proof covering another activity id, the object unchanged", "id"],
    ["a proof whose creator key is on another host than the author", "host"],
    ["a proof whose expires is earlier than the request", "expired"],
  ])("drops %s", async (_name, kind) => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const other = await note(t, bob);
    let body: Json;
    if (kind === "forged") {
      body = await ldSigned(deletion(bob, status.uri), { ...bob, privateKey: dan.privateKey });
    } else if (kind === "relayer") {
      body = await ldSigned(deletion(bob, status.uri), dan);
    } else if (kind === "id") {
      const signed = await ldSigned(deletion(bob, status.uri), bob);
      body = { ...signed, id: `${bob.uri}#delete-${nextId()}` };
    } else if (kind === "host") {
      body = await ldSigned(deletion(bob, status.uri), { ...bob, keyId: `${RELAY}/users/bob#main-key` });
    } else if (kind === "expired") {
      body = await mastodon47Signed(deletion(bob, status.uri), bob, { expires: signTime(NOW - 1000) });
    } else {
      const signed = await ldSigned(deletion(bob, other.uri), bob);
      body = { ...signed, object: { id: status.uri, type: "Tombstone", atomUri: status.uri } };
    }
    await dropped(t, bob, dan, body, status.uri, "proof-invalid");
  });

  it("drops a relay whose proof's author document is gone, and answers 503 while it is unavailable", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const signed = await ldSigned(deletion(bob, status.uri), bob);
    t.web.fail(bob.uri, 503);
    expect(await loggedRefusals(() => t.post(dan, signed))).toEqual({
      status: 503,
      refused: [[{ event: "kopje.inbox.refused", status: 503, reason: "actor-unavailable" }]],
    });
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
    const author = "SELECT display_name, raw, fetched_at, document_revision FROM accounts WHERE uri = ?";
    const before = await sql(t.store, author, bob.uri);
    // A 404 (a 410 at bob's URI would delete him: test/inbox-gone.test.ts).
    t.web.fail(bob.uri, 404);
    expect(await loggedRefusals(() => t.post(dan, signed))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "author-unusable" }]],
    });
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
    expect(
      await sql(t.store, "SELECT count(*) AS n FROM inbound_retractions WHERE target_uri = ?", status.uri),
    ).toEqual([{ n: 0 }]);
    expect(await sql(t.store, author, bob.uri)).toEqual(before);
  });

  // A relayed LD-signed Delete whose embedded object has the Delete's own id is not proven, as in Mastodon 4.7.7
  // (author-proof.ts describesItsIdTwice), before the author's document is fetched; the same Delete with distinct ids
  // proves.
  it("drops a relayed Delete whose embedded object has the Delete's own id, and applies it with distinct ids", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const fetched = t.web.fetched.length;
    await dropped(
      t,
      bob,
      dan,
      await ldSigned(mastodonDelete(bob, status.uri, status.uri), bob),
      status.uri,
      "proof-invalid",
    );
    expect(t.web.fetched.slice(fetched).filter((url) => url === bob.uri)).toEqual([]);
    expect(await t.post(dan, await ldSigned(mastodonDelete(bob, status.uri, `${status.uri}#delete`), bob))).toBe(202);
    await settle(t.store);
    expect(await stored(t.store, status.uri)).toBeNull();
  });

  // A forwarded LD-signed Delete whose @context leaves one of its keys undefined is not proven, as in Mastodon 4.7.7
  // (author-proof.ts leavesKeyUndefined), before the author's document is fetched: alone, and with the object reusing
  // the Delete's id, while bob's document cannot be loaded (which, fetched, would answer 503).
  it.each([
    ["atomUri undefined", false],
    ["atomUri undefined and the object reusing the Delete's id", true],
  ])("drops a forwarded Delete with %s without fetching its author", async (_name, reused) => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const id = reused ? status.uri : `${status.uri}#delete-${nextId()}`;
    const forwarded = mastodonForwarded(mastodonDelete(bob, status.uri, id), forwardedContextWithout("atomUri"));
    const body = await mastodon47Signed(forwarded, bob, { unsafe: true });
    t.web.fail(bob.uri, 503);
    const fetched = t.web.fetched.length;
    expect(await loggedRefusals(() => t.post(dan, body))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "proof-invalid" }]],
    });
    expect(t.web.fetched.slice(fetched).filter((url) => url === bob.uri)).toEqual([]);
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("drops a relayed Delete whose embedded object reuses the Delete's id at a spooled replay too", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const init = await signedInit(dan, "/inbox", await ldSigned(mastodonDelete(bob, status.uri, status.uri), bob), {
      at: NOW,
    });
    const request = {
      url: "https://kopje.test/inbox",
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
    ).toMatchObject({ status: 202, reason: "proof-invalid" });
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("drops a relay whose signed graph does not assert Delete", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    // bob signed a document of no type; the relay adds `type: "Delete"` under a context that maps `type` to nothing, so
    // the graph the signature covers still has no type.
    const unsigned = deletion(bob, status.uri);
    delete unsigned.type;
    const signed = await ldSigned(unsigned, bob);
    const relayed = { ...signed, "@context": [...(signed["@context"] as unknown[]), { type: null }], type: "Delete" };
    await dropped(t, bob, dan, relayed, status.uri, "ld-context");
  });

  it("drops a body naming a remote context, which the request's loaders never fetch", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const remote = "https://relay.example/context.jsonld";
    const document = { "@context": { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" } };
    t.web.serve(remote, document);
    // Signed by a loader that serves the remote context, so the signature verifies over it.
    const unsigned = { ...deletion(bob, status.uri), "@context": [AS, remote, SECURITY] };
    const signed = await signJsonLd(unsigned, bob.privateKey, new URL(bob.keyId), {
      contextLoader: (url) =>
        url === remote ? Promise.resolve({ document, documentUrl: url, contextUrl: null }) : contexts(url),
    });
    const { "@context": _context, ...signature } = signed.signature;
    await dropped(t, bob, dan, { ...signed, signature }, status.uri, "ld-context");
    expect(t.web.fetched).not.toContain(remote);
  });

  it("refuses a relay whose HTTP signer does not own its key", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    // A key that names dan as its owner, served with mallory's material, while dan's document lists that key id with
    // dan's own material: the id matches (as Fedify's ownership check reads it), the key material does not (ID-1).
    const keyUrl = `${RELAY}/keys/dan`;
    const mallory = await mastodonActor(t.web, "mallory", { origin: RELAY, key: 7 });
    t.web.serve(dan.uri, { ...dan.document, publicKey: { id: keyUrl, owner: dan.uri, publicKeyPem: dan.pem } });
    t.web.serve(keyUrl, {
      "@context": [AS, SECURITY, { Key: "sec:Key" }],
      id: keyUrl,
      type: "Key",
      owner: dan.uri,
      publicKeyPem: mallory.pem,
    });
    const signed = await ldSigned(deletion(bob, status.uri), bob);
    expect(await t.post(mallory, signed, { keyId: keyUrl })).toBe(401);
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("refuses a proven Delete of a status stored as another author's", async () => {
    const { t, bob, erin, dan } = await world();
    // erin's status, of bob's origin: bob's proof of its Delete does not make him its author.
    const status = await note(t, erin);
    expect(await t.post(dan, await ldSigned(deletion(bob, status.uri), bob))).toBe(202);
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("refuses a proven Delete of a status whose uri is not of the author's origin", async () => {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    // bob's status stored under a uri of another origin (as an import may hold one).
    const foreign = `https://elsewhere.example/statuses/${nextId()}`;
    await sql(t.store, "UPDATE statuses SET uri = ? WHERE id = ?", foreign, status.id);
    // The Delete's own id is of bob's origin (ID-1), its object not.
    const body = { ...deletion(bob, foreign), id: `${bob.uri}#delete-${nextId()}` };
    expect(await t.post(dan, await ldSigned(body, bob))).toBe(202);
    expect(await stored(t.store, foreign)).toEqual({ visibility: "public", withdrawn: 0 });
  });

  it("refuses a proven Delete of a private, direct or limited status", async () => {
    const { t, bob, dan } = await world();
    const priv = await note(t, bob, FOLLOWERS_ONLY(bob));
    // Addressed to alice and mentioning her: direct; addressed to her without the mention: limited.
    const mention = { type: "Mention", href: ALICE_URI, name: "@alice@kopje.test" };
    const direct = await note(t, bob, { to: [ALICE_URI], cc: [], tag: [mention] });
    const limited = await note(t, bob, { to: [ALICE_URI], cc: [], tag: [] });
    for (const [status, visibility] of [
      [priv, "private"],
      [direct, "direct"],
      [limited, "limited"],
    ] as const) {
      const before = await stored(t.store, status.uri);
      expect(before, visibility).toEqual({ visibility, withdrawn: 0 });
      expect(await t.post(dan, await ldSigned(deletion(bob, status.uri), bob))).toBe(202);
      expect(await stored(t.store, status.uri)).toEqual(before);
    }
  });

  it("refuses a proven Delete of a boost", async () => {
    const { t, bob, erin, dan } = await world();
    const original = await note(t, erin);
    const boost = announce(bob, original.uri);
    expect(await t.post(bob, boost)).toBe(202);
    expect(await stored(t.store, boost.id)).toMatchObject({ withdrawn: 0 });
    expect(await t.post(dan, await ldSigned(deletion(bob, boost.id), bob))).toBe(202);
    expect(await stored(t.store, boost.id)).toMatchObject({ withdrawn: 0 });
  });

  it("drops a relayed Delete of an actor, proven or not", async () => {
    const { t, bob, erin, dan } = await world();
    // Of the actor itself (a DeleteActor: no relay of it is applied), and of another actor of its origin.
    expect(await loggedRefusals(async () => t.post(dan, await idOnly(bob, bob.uri)))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
    });
    expect(await t.post(dan, await idOnly(bob, erin.uri))).toBe(202);
    const accounts = await sql<{ uri: string }>(
      t.store,
      "SELECT uri FROM accounts WHERE uri IN (?, ?) ORDER BY uri",
      bob.uri,
      erin.uri,
    );
    expect(accounts).toEqual([{ uri: bob.uri }, { uri: erin.uri }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM inbound_retractions WHERE target_uri = ?", erin.uri)).toEqual([
      { n: 0 },
    ]);
  });
});

describe("a relayed status Delete is decided again by the Store (ID-1)", () => {
  // While the Worker fetches bob's document to verify his proof, `change` alters the status: the Store, which reads it
  // again in its own transaction, applies nothing.
  async function raced(change: (t: Setup, status: { uri: string; id: string }, bob: TestActor) => Promise<void>) {
    const { t, bob, dan } = await world();
    const status = await note(t, bob);
    const signed = await ldSigned(deletion(bob, status.uri), bob);
    const held = t.web.hold(bob.uri);
    const relayed = t.post(dan, signed);
    await held.reached;
    await change(t, status, bob);
    held.release();
    expect(await relayed).toBe(202);
    return { t, status };
  }

  it("applies nothing to a status that turned private meanwhile", async () => {
    const { t, status } = await raced(async (t, status) => {
      await sql(t.store, "UPDATE statuses SET visibility = 'private' WHERE id = ?", status.id);
    });
    expect(await stored(t.store, status.uri)).toEqual({ visibility: "private", withdrawn: 0 });
  });

  it("applies nothing more to a status its author deleted meanwhile", async () => {
    const { t, status } = await raced(async (t, status, bob) => {
      await boostAndListen(t, status.id);
      expect(await t.post(bob, await ldSigned(deletion(bob, status.uri), bob))).toBe(202);
    });
    const after = await effects(t, status.uri);
    expect(after).toMatchObject({ statuses: 0, streamed: 1, retractions: 2, boosts: 0 });
    expect(after.outbound.filter((o) => o.type === "Delete")).toHaveLength(1);
  });
});

describe("a relayed status Delete replayed (ID-1, ID-7)", () => {
  it("applies once: the same relayed Delete twice, or after the author's own", async () => {
    for (const first of ["relayed", "author"] as const) {
      const { t, bob, dan } = await world();
      const status = await note(t, bob);
      await boostAndListen(t, status.id);
      const signed = await ldSigned(deletion(bob, status.uri), bob);
      expect(await t.post(first === "relayed" ? dan : bob, signed)).toBe(202);
      // Again while the removal runs, and again once it is done.
      expect(await t.post(dan, signed)).toBe(202);
      const after = await effects(t, status.uri);
      expect(await t.post(dan, signed)).toBe(202);
      expect(await effects(t, status.uri), first).toEqual(after);
      expect(after).toMatchObject({ statuses: 0, streamed: 1, retractions: 2, boosts: 0 });
      expect(
        after.outbound.filter((o) => o.type === "Delete"),
        first,
      ).toHaveLength(1);
    }
  }, 60_000);

  it("records a proven relayed Delete of a status Kopje does not hold as a retraction, so it never appears", async () => {
    const { t, bob, dan } = await world();
    const unseen = mastodonNote(bob);
    expect(await t.post(dan, await ldSigned(deletion(bob, unseen.id), bob))).toBe(202);
    expect(await sql(t.store, "SELECT count(*) AS n FROM inbound_retractions WHERE target_uri = ?", unseen.id)).toEqual(
      [{ n: 1 }],
    );
    expect(await t.post(bob, create(bob, unseen))).toBe(202);
    expect(await stored(t.store, unseen.id)).toBeNull();
  });
});

// A relay Kopje does not apply (a forwarded reply or edit, or an actor's Delete) whose HTTP signer owns its key is
// dropped with 202 before any Store write, as Mastodon's inbox answers it; a signer whose ownership is not established
// answers as any other request does. The bodies are what Mastodon 4.7 forwards (mastodonForwardedActivity): frank's
// reply to dan's status (Activity::Create#forward_for_reply, signed by dan) and bob's edit of a status dan boosted
// (ProcessStatusUpdateService#forward_activity!), each with its author's LD signature.
describe("a relay of another type is dropped once its signer owns its key (ID-1)", () => {
  // The world, with its inbox requests through a counting Store; `post` answers the status and the refusals logged.
  async function relayWorld() {
    const w = await world();
    const counting = countingStore(w.t.store);
    const h = harness(counting.stub, {}, undefined, { keygen: fixtureKeyGen, loader: w.t.web.loader }, () => NOW);
    const post = (signer: TestActor, body: Json, keyId?: string) =>
      loggedRefusals(async () => {
        const init = await signedInit(signer, "/inbox", body, { at: NOW, ...(keyId === undefined ? {} : { keyId }) });
        return (await h.request("/inbox", init)).status;
      });
    return { ...w, counting, post };
  }

  // frank's reply to dan's status, and bob's edit of `uri`, as dan's Mastodon forwards them.
  async function reply(t: Setup, dan: TestActor) {
    const frank = await mastodonActor(t.web, "frank", { key: 8 });
    const parent = `${dan.uri}/statuses/1`;
    const n = mastodonNote(frank, { inReplyTo: parent, inReplyToAtomUri: parent });
    const signed = await mastodon47Signed({ ...create(frank, n), "@context": MASTODON_47_FORWARDED_CONTEXT }, frank);
    return { frank, uri: n.id, body: mastodonForwardedActivity(signed) };
  }
  async function edit(bob: TestActor, uri: string) {
    const n = { ...mastodonNote(bob), id: uri, content: "<p>edited</p>", contentMap: { en: "<p>edited</p>" } };
    const unsigned = { ...update(bob, n, "2026-10-11T13:00:00Z"), "@context": MASTODON_47_FORWARDED_CONTEXT };
    return mastodonForwardedActivity(await mastodon47Signed(unsigned, bob));
  }

  const ACCOUNT = "SELECT display_name, raw, fetched_at, document_revision FROM accounts WHERE uri = ?";
  // What a relay could change: statuses, accounts, retractions, outbound activities and quotes.
  async function snapshot(t: Setup) {
    const [counts] = await sql(
      t.store,
      `SELECT (SELECT count(*) FROM statuses) AS statuses, (SELECT count(*) FROM accounts) AS accounts,
				(SELECT count(*) FROM inbound_retractions) AS retractions, (SELECT count(*) FROM outbound_activities) AS outbound,
				(SELECT count(*) FROM quotes) AS quotes, (SELECT group_concat(content) FROM statuses) AS contents`,
    );
    return counts;
  }

  it("drops a forwarded reply from a signer whose key the Store holds, fetching nothing", async () => {
    const { t, dan, counting, post } = await relayWorld();
    // dan follows alice: his key and document are stored, fresh.
    expect(
      await t.post(dan, {
        "@context": AS,
        id: `${dan.uri}#follows/${nextId()}`,
        type: "Follow",
        actor: dan.uri,
        object: ALICE_URI,
      }),
    ).toBe(202);
    const { frank, uri, body } = await reply(t, dan);
    const before = { state: await snapshot(t), dan: await sql(t.store, ACCOUNT, dan.uri) };
    const fetched = t.web.fetched.length;
    expect(await post(dan, body)).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
    });
    expect(t.web.fetched.slice(fetched)).toEqual([]);
    expect(counting.calls).not.toContain("receiveActivity");
    expect({ state: await snapshot(t), dan: await sql(t.store, ACCOUNT, dan.uri) }).toEqual(before);
    expect(await sql(t.store, "SELECT 1 FROM accounts WHERE uri = ?", frank.uri)).toEqual([]);
    expect(await stored(t.store, uri)).toBeNull();
  });

  it("drops a forwarded edit from a signer whose document, fetched, lists its key", async () => {
    const { t, bob, dan, counting, post } = await relayWorld();
    const status = await note(t, bob);
    const before = { state: await snapshot(t), bob: await sql(t.store, ACCOUNT, bob.uri) };
    const fetched = t.web.fetched.length;
    expect(await post(dan, await edit(bob, status.uri))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
    });
    expect(t.web.fetched.slice(fetched)).toEqual([dan.uri]);
    expect(counting.calls).not.toContain("receiveActivity");
    expect({ state: await snapshot(t), bob: await sql(t.store, ACCOUNT, bob.uri) }).toEqual(before);
    expect(await sql(t.store, "SELECT 1 FROM accounts WHERE uri = ?", dan.uri)).toEqual([]);
  });

  // A key that names dan as its owner, served with mallory's material, while dan's document lists that key id with
  // dan's own material (as "refuses a relay whose HTTP signer does not own its key").
  it("refuses a forwarded edit from a signer whose document does not list its key", async () => {
    const { t, bob, dan, counting, post } = await relayWorld();
    const status = await note(t, bob);
    const keyUrl = `${RELAY}/keys/dan`;
    const mallory = await mastodonActor(t.web, "mallory", { origin: RELAY, key: 7 });
    t.web.serve(dan.uri, { ...dan.document, publicKey: { id: keyUrl, owner: dan.uri, publicKeyPem: dan.pem } });
    t.web.serve(keyUrl, {
      "@context": [AS, SECURITY, { Key: "sec:Key" }],
      id: keyUrl,
      type: "Key",
      owner: dan.uri,
      publicKeyPem: mallory.pem,
    });
    const before = await snapshot(t);
    expect(await post(mallory, await edit(bob, status.uri), keyUrl)).toEqual({
      status: 401,
      refused: [[{ event: "kopje.inbox.refused", status: 401, reason: "not-key-owner" }]],
    });
    expect(counting.calls).not.toContain("receiveActivity");
    expect(await snapshot(t)).toEqual(before);
  });

  // Fedify's key-owner check fetches the signer's document through the request's memoized loader while it verifies the
  // HTTP signature (a separate key names it as its owner), before any relay is considered: a transient failure there
  // fails the verification, so the sender retries.
  it("refuses a forwarded edit while its signer's document is unavailable, as any signature it cannot verify", async () => {
    const { t, bob, dan, post } = await relayWorld();
    const status = await note(t, bob);
    const keyUrl = `${RELAY}/keys/dan`;
    t.web.serve(keyUrl, {
      "@context": [AS, SECURITY, { Key: "sec:Key" }],
      id: keyUrl,
      type: "Key",
      owner: dan.uri,
      publicKeyPem: dan.pem,
    });
    t.web.fail(dan.uri, 503);
    const before = await snapshot(t);
    expect(await post(dan, await edit(bob, status.uri), keyUrl)).toEqual({
      status: 401,
      refused: [[{ event: "kopje.inbox.refused", status: 401, reason: "invalidSignature" }]],
    });
    expect(t.web.fetched).toContain(dan.uri);
    expect(await snapshot(t)).toEqual(before);
  });

  it("refuses a relay whose signer is a local account", async () => {
    const { t, bob, post } = await relayWorld();
    const status = await note(t, bob);
    // A document at alice's uri (served by the test web, as a forged answer would be) listing a key of mallory's
    // material in alice's name: the key's owner, and so the signer, is a local account, and no other check refuses it.
    const keyUrl = `${ALICE_URI}#forged-key`;
    const mallory = await mastodonActor(t.web, "mallory", { origin: RELAY, key: 7 });
    t.web.serve(ALICE_URI, {
      ...mallory.document,
      id: ALICE_URI,
      inbox: `${ALICE_URI}/inbox`,
      publicKey: { id: keyUrl, owner: ALICE_URI, publicKeyPem: mallory.pem },
    });
    const before = await snapshot(t);
    expect(await post(mallory, await edit(bob, status.uri), keyUrl)).toEqual({
      status: 401,
      refused: [[{ event: "kopje.inbox.refused", status: 401, reason: "not-key-owner" }]],
    });
    expect(await snapshot(t)).toEqual(before);
  });

  it("refuses an activity of a local actor relayed by another server, before any relay is considered", async () => {
    const { t, dan, post } = await relayWorld();
    const n = { ...mastodonNote(dan), id: `${ALICE_URI}/statuses/${nextId()}`, attributedTo: ALICE_URI };
    const body = { ...create(dan, n), actor: ALICE_URI };
    const before = await snapshot(t);
    expect(await post(dan, body)).toEqual({
      status: 401,
      refused: [[{ event: "kopje.inbox.refused", status: 401, reason: "local-actor" }]],
    });
    expect(await snapshot(t)).toEqual(before);
  });
});

// LR-g (#1717): the forms in which Kopje reads an LD-signed retraction as Mastodon's compaction writes it (ld-signed-body.ts
// RETRACTIONS) apply nothing more when another server relays it. A relay is decided on the body as received
// (inbound.ts relayed, author-proof.ts profileOf), which none of the forms is in: a status Delete in one of them is
// dropped though its author's proof verifies (the id-only one as Kopje signs it applies, above), one whose object is
// an array ignored before (Mastodon's inbox raises on it, ld-signed-body.ts inboxRaises), and any other retraction is
// not applied.
describe("a relayed retraction in the forms #1717 reads applies nothing (ID-1)", () => {
  // bob's Delete of `uri` in Kopje's id-only form (idOnly), changed to `form` and then signed by bob's key.
  async function signedInForm(bob: TestActor, uri: string, form: Form): Promise<Json> {
    const body = FORMS[form]({
      "@context": [AS, SECURITY],
      id: `${uri}#delete-${nextId()}`,
      type: "Delete",
      actor: bob.uri,
      to: [PUBLIC],
      object: uri,
    });
    return signJsonLd(body, bob.privateKey, new URL(bob.keyId), { contextLoader: contexts });
  }

  it.each(Object.keys(FORMS) as Form[])(
    "drops a status Delete of bob's, %s, though its proof verifies",
    async (form) => {
      const { t, bob, dan } = await world();
      const status = await note(t, bob);
      const body = await signedInForm(bob, status.uri, form);
      await dropped(t, bob, dan, body, status.uri, Array.isArray(body.object) ? undefined : "proof-invalid");
    },
  );

  const OTHERS: Retraction[] = ["Undo(Follow)", "Reject(Follow)", "Block", "Undo(Block)"];
  it.each((Object.keys(FORMS) as Form[]).flatMap((form) => OTHERS.map((name) => [name, form] as const)))(
    "does not apply bob's %s, %s",
    async (name, form) => {
      const { t, dan } = await world();
      const edges = "SELECT (SELECT count(*) FROM blocks) AS blocks, (SELECT count(*) FROM follows) AS follows";
      const before = await sql(t.store, edges);
      expect(await loggedRefusals(async () => t.post(dan, FORMS[form](retraction(name))))).toEqual({
        status: 202,
        refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
      });
      await settle(t.store);
      expect(await sql(t.store, edges)).toEqual(before);
    },
  );

  // #1717, form 4: bob's Undo of his block typed as absolute IRIs, with an array in an array and a blank node as an id,
  // which his own delivery lifts, is not applied when dan relays it, and the block stays.
  it("does not apply bob's Undo(Block) typed as absolute IRIs in a body of form 4", async () => {
    const { t, bob, dan } = await world();
    const block = { "@context": AS, id: BOB_BLOCK, type: "Block", actor: bob.uri, object: ALICE_URI };
    expect(await t.post(bob, block)).toBe(202);
    const undo = retraction("Undo(Block)");
    const body = {
      ...undo,
      type: `${AS}#Undo`,
      object: { ...(undo.object as Json), type: `${AS}#Block` },
      cc: [[PUBLIC]],
      instrument: { id: "_:client" },
    };
    const blocks = "SELECT count(*) AS blocks FROM blocks";
    expect(await sql(t.store, blocks)).toEqual([{ blocks: 1 }]);
    expect(await loggedRefusals(async () => t.post(dan, body))).toEqual({
      status: 202,
      refused: [[{ event: "kopje.inbox.refused", status: 202, reason: "relay-not-applied" }]],
    });
    await settle(t.store);
    expect(await sql(t.store, blocks)).toEqual([{ blocks: 1 }]);
    expect(await t.post(bob, body)).toBe(202);
    await settle(t.store);
    expect(await sql(t.store, blocks)).toEqual([{ blocks: 0 }]);
  });
});

import {
  type DocumentLoader,
  encodeMultibase,
  importPem,
  preloadedContexts,
  signJsonLd,
  verifyJsonLd,
  verifyObject,
} from "@fedify/fedify";
import { Delete } from "@fedify/vocab";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deleteSigning, SIGNATURE_VALUE_MAX, stampDeleteActivity } from "../src/domain/activities";
import { forwardSubject } from "../src/domain/deliveries";
import {
  describesItsIdTwice,
  PROFILES,
  PROOF_VALUE_MAX,
  type ProofVerifiers,
  relayedOnward,
  verifyAuthorProof,
} from "../src/federation/author-proof";
import { DOCUMENT_BODY_LIMIT } from "../src/federation/loader";
import { MASTODON_CONTEXT_TERMS, MASTODON_NAMED_CONTEXTS } from "../src/federation/mastodon-context";
import { actorProjection } from "../src/federation/remote-actor";
import { INBOX_BODY_LIMIT } from "../src/platform/body";
import { withinJsonBounds } from "../src/platform/json-bounds";
import { deepest, observeHandOff, SCOPED } from "./actor-witness";
import { bearer, settle, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import {
  fepActor,
  forwardedContextWithout,
  MASTODON_45_FORWARDED_CONTEXT,
  MASTODON_47_FORWARDED_CONTEXT,
  MASTODON_FORWARDED_CONTEXTS,
  MASTODON_477_FORWARDED_CONTEXT,
  mastodon47Actor,
  mastodon47Signed,
  mastodonDelete,
  mastodon50Reforwarded,
  mastodonForwarded,
  mastodonSigned,
  mastodonStampDelete,
  signTime,
} from "./author-proof-helpers";
import corpus from "./fixtures/ld-signed/corpus.json";
import { RSA_16384_DELETE, RSA_16384_PEM } from "./fixtures/rsa-16384-delete";
import { RSA_2048_PEM } from "./fixtures/witness-keys";
import { loggedRefusals, MASTODON, mastodonActor, RemoteWeb, type TestActor } from "./inbox-helpers";
import { ALICE, AS, create, followed, mastodonNote, nextId, PUBLIC, setup } from "./inbox-status-helpers";
import { contexts } from "./quote-helpers";

// ID-1: an author proof is considered only on a body in one of the sender profiles (federation/author-proof.ts
// PROFILES): its @context one profile's, verbatim, and every key at every level one its sender writes, so its JSON-LD
// meaning is its literal JSON. Each profile passes as its sender builds it; every other form is refused with a
// signature that verifies, including each exploit found against reading the body apart from the verified graph.

type Json = Record<string, unknown>;

const SECURITY = "https://w3id.org/security/v1";
const IDENTITY = "https://w3id.org/identity/v1";
const CID = "https://www.w3.org/ns/cid/v1";
const WEBFINGER = "https://purl.archive.org/socialweb/webfinger";
const RELAY = "https://relay.example";
const DAY = 24 * 60 * 60 * 1000;

// The extension object Mastodon 4.6 and 4.7 forward under.
const EXTENSIONS_46 = MASTODON_47_FORWARDED_CONTEXT.at(-1) as Json;

async function world() {
  const web = new RemoteWeb();
  const bob = await mastodonActor(web, "bob");
  const fep = await fepActor(web, "erin");
  const status = `${bob.uri}/statuses/1`;
  return { web, bob, fep, status };
}

// Whether `body` proves the Delete of `object` by `actor`, its id the literal one, for a request received at `at`.
function proves(body: Json, actor: TestActor, object: string, at = NOW): Promise<boolean> {
  return verifyAuthorProof(body, { id: body.id as string, actor: actor.uri, object }, actor.document, at);
}

// The actor's document at its URI (any fragment), every context at its own.
function actorLoader(actor: TestActor): DocumentLoader {
  return (url) =>
    url.split("#")[0] === actor.uri
      ? Promise.resolve({ document: actor.document, documentUrl: actor.uri, contextUrl: null })
      : contexts(url);
}

// Whether Fedify alone, given the actor's document and every context, accepts `body`'s signature or proof: so that a
// refusal of `verifyAuthorProof` comes from Kopje's clause alone.
async function fedifyAccepts(body: Json, actor: TestActor): Promise<boolean> {
  const options = { documentLoader: actorLoader(actor), contextLoader: contexts };
  return "proof" in body ? (await verifyObject(Delete, body, options)) !== null : verifyJsonLd(body, options);
}

// A refusal by Kopje's clause alone: Fedify accepts `body`'s signature or proof, and verifyAuthorProof refuses it at
// `at`.
async function refused(body: Json, actor: TestActor, object: string, message?: string, at = NOW): Promise<void> {
  expect(await fedifyAccepts(body, actor), message).toBe(true);
  expect(await proves(body, actor, object, at), message).toBe(false);
}

// A signature altered after signing: Fedify alone refuses it, and so does verifyAuthorProof (its profile and time
// checks pass, so only the signature fails).
async function forged(body: Json, actor: TestActor, object: string, message?: string): Promise<void> {
  expect(await fedifyAccepts(body, actor), message).toBe(false);
  expect(await proves(body, actor, object), message).toBe(false);
}

// The network, as Fedify's default loaders and any fetch reach it: every request recorded and answered from `served`
// (404 otherwise), so a verification that fell back to it would be seen, and would find what it asked for.
function network(served: Record<string, unknown>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url;
    const body = served[url];
    return Promise.resolve(
      body === undefined
        ? new Response("Not Found", { status: 404 })
        : new Response(JSON.stringify(body), { headers: { "content-type": "application/ld+json" } }),
    );
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

// An RsaSignature2017 as Fedify's signJsonLd writes it (federation/ld-sign.ts), its own @context security/v1 (2.4.6).
async function fedifySigned(json: Json, signer: TestActor): Promise<Json> {
  return signJsonLd(json, signer.privateKey, new URL(signer.keyId), { contextLoader: contexts });
}

describe("each sender profile passes as its sender builds it", () => {
  it("names only preloaded context URLs, a distinct form per profile", () => {
    const urls = Object.values(PROFILES).flatMap((p) =>
      p.context === "forwarded"
        ? MASTODON_NAMED_CONTEXTS.flat()
        : p.context.filter((c): c is string => typeof c === "string"),
    );
    expect(urls.filter((url) => preloadedContexts[url] === undefined)).toEqual([]);
    const keys = Object.values(PROFILES).map((p) => JSON.stringify([p.context, p.form, p.object, p.signature]));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("Mastodon 4.5's status Delete (DeleteSerializer, LinkedDataSignature#sign!)", async () => {
    const { bob, status } = await world();
    expect(await proves(await mastodonSigned(mastodonDelete(bob, status), bob), bob, status)).toBe(true);
  });

  it("Mastodon 4.7's status and stamp Deletes, sign! writing expires", async () => {
    const { bob, status } = await world();
    const body = await mastodon47Signed(mastodonDelete(bob, status), bob);
    expect((body.signature as Json).expires).toBe(signTime(NOW + 2 * DAY));
    expect(await proves(body, bob, status)).toBe(true);
    const stamp = {
      uri: `${bob.uri}/quote_authorizations/1`,
      quoting: "https://quoter.example/notes/1",
      quoted: status,
    };
    expect(await proves(await mastodon47Signed(mastodonStampDelete(bob, stamp), bob), bob, stamp.uri)).toBe(true);
  });

  it("a Mastodon 4.7 author's Delete, its document of 4.7's shape and its key #rsa-…", async () => {
    const { web } = await world();
    const ann = await mastodon47Actor(web, "ann", { key: 4 });
    const status = `${ann.uri}/statuses/1`;
    expect(ann.keyId).toMatch(/#rsa-[0-9a-f]{16}$/);
    expect(await proves(await mastodon47Signed(mastodonDelete(ann, status), ann), ann, status)).toBe(true);
    expect(await proves(await mastodonSigned(mastodonDelete(ann, status), ann), ann, status)).toBe(true);
  });

  it("Mastodon 4.5's stamp Delete (DeleteQuoteAuthorizationSerializer, its QuoteAuthorization embedded)", async () => {
    const { bob, status } = await world();
    const stamp = {
      uri: `${bob.uri}/quote_authorizations/1`,
      quoting: "https://quoter.example/notes/1",
      quoted: status,
    };
    const body = await mastodonSigned(mastodonStampDelete(bob, stamp), bob);
    expect(await proves(body, bob, stamp.uri)).toBe(true);
  });

  it("Kopje's status Delete (activities.ts deleteSigning, signed as ld-sign.ts signs)", async () => {
    const { bob, status } = await world();
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    if (signing.kind !== "signed") {
      throw new Error("not signable");
    }
    const signed = await fedifySigned(signing.activity, bob);
    expect(await proves(signed, bob, status)).toBe(true);
    // As a Kopje on Fedify before 2.4.6 signs it: the signature's own @context identity/v1, which Fedify's verifier
    // replaces with identity/v1 whatever it is.
    const before246 = { ...signed, signature: { ...(signed.signature as Json), "@context": IDENTITY } };
    expect(await proves(before246, bob, status)).toBe(true);
  });

  it("Kopje's stamp Delete (activities.ts stampDeleteActivity, signed as ld-sign.ts signs)", async () => {
    const { bob } = await world();
    const stamp = `${bob.uri}/quote_authorizations/1`;
    expect(await proves(await fedifySigned(stampDeleteActivity(bob.uri, stamp), bob), bob, stamp)).toBe(true);
  });

  it("a Delete Fedify signs with an FEP-8b32 proof (signObject, its default Delete context)", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const signed = await fep.fedify(`${status}#delete`, status);
    expect(await proves(signed, fep.actor, status)).toBe(true);
    // As Fedify before 2.4.6 writes it: identity/v1 and ActivityStreams lead the context, which the proof copies.
    const context = signed["@context"] as unknown[];
    expect(context.slice(0, 2)).toEqual([AS, SECURITY]);
    const { proof: _proof, ...unsigned } = signed;
    const before246 = await fep.sign({ ...unsigned, "@context": [IDENTITY, AS, ...context.slice(2)] });
    expect(await proves(before246, fep.actor, status)).toBe(true);
  });
});

// A relayed LD-signed Delete whose embedded object has the Delete's own id is not proven, as in Mastodon 4.7.7; the
// check is the relay's (inbound.ts), so the proof itself still holds (an author's own Delete of that shape forwards).
describe("a Delete whose embedded object has its own id", () => {
  it("is one in each LD-signed profile with an embedded object, and not with distinct ids, an IRI or a proof", async () => {
    const { bob, fep, status } = await world();
    const stamp = {
      uri: `${bob.uri}/quote_authorizations/1`,
      quoting: "https://quoter.example/notes/1",
      quoted: status,
    };
    const same = [
      await mastodonSigned(mastodonDelete(bob, status, status), bob),
      await mastodon47Signed(mastodonDelete(bob, status, status), bob),
      await mastodonSigned({ ...mastodonStampDelete(bob, stamp), id: stamp.uri }, bob),
      await fedifySigned(mastodonForwarded(mastodonDelete(bob, status, status)), bob),
    ];
    for (const body of same) {
      expect(describesItsIdTwice(body)).toBe(true);
      expect(await proves(body, bob, (body.object as Json).id as string)).toBe(true);
    }
    const distinct = [
      await mastodonSigned(mastodonDelete(bob, status), bob),
      await mastodonSigned(mastodonStampDelete(bob, stamp), bob),
      await fep.fedify(status, status),
    ];
    for (const body of distinct) {
      expect(describesItsIdTwice(body)).toBe(false);
    }
    expect(await proves(distinct[2]!, fep.actor, status)).toBe(true);
    // Fedify's embedded Tombstone under a proof, with an LD signature or without: not checked, as in Mastodon 5.0
    // (ObjectIntegrityProof#verify_actor!).
    const fepStatus = `${fep.actor.uri}/statuses/1`;
    for (const before246 of [false, true]) {
      const both = await fep.both(fepStatus, fepStatus, { before246 });
      for (const body of [both, withoutSignature(both)]) {
        expect(describesItsIdTwice(body)).toBe(false);
        expect(await proves(body, fep.actor, fepStatus)).toBe(true);
      }
    }
  });
});

describe("a body outside every profile is refused, its signature valid (ID-1)", () => {
  // bob's Mastodon status Delete with `change` made before signing.
  async function variant(change: (body: Json) => Json) {
    const { bob, status } = await world();
    return { bob, status, body: await mastodonSigned(change(mastodonDelete(bob, status)), bob) };
  }
  const ATOM = { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" };

  it.each([
    ["an extra inline term", [AS, { ...ATOM, summary: "as:summary" }, SECURITY]],
    ["a reordered array", [SECURITY, ATOM, AS]],
    ["the inline object before the URLs", [ATOM, AS, SECURITY]],
    ["an inline term of the same IRI", [AS, { ...ATOM, Delete: "as:Delete" }, SECURITY]],
  ])("a context not a profile's: %s", async (_name, context) => {
    const { bob, status, body } = await variant((b) => ({ ...b, "@context": context }));
    await refused(body, bob, status);
  });

  it.each([
    ["an extra top-level key", { published: "2026-11-13T00:00:00Z" }],
    ["an @type beside type", { "@type": "https://www.w3.org/ns/activitystreams#Delete" }],
    ["a full-IRI key", { "https://www.w3.org/ns/activitystreams#summary": "x" }],
    ["a compact-IRI key", { "as:summary": "x" }],
    ["a cc the sender does not write", { cc: [PUBLIC] }],
  ])("%s", async (_name, extra) => {
    const { bob, status, body } = await variant((b) => ({ ...b, ...extra }));
    await refused(body, bob, status);
  });

  it("an addressee that is not a string", async () => {
    const { bob, status, body } = await variant((b) => ({ ...b, to: [{ id: PUBLIC }] }));
    await refused(body, bob, status);
  });

  it("an id, actor or object other than the one the Worker read", async () => {
    const { bob, status, body } = await variant((b) => b);
    const read = { id: body.id as string, actor: bob.uri, object: status };
    expect(await verifyAuthorProof(body, read, bob.document, NOW)).toBe(true);
    for (const other of [{ id: `${bob.uri}#delete-2` }, { object: `${status}0` }]) {
      expect(await verifyAuthorProof(body, { ...read, ...other }, bob.document, NOW), JSON.stringify(other)).toBe(
        false,
      );
    }
  });

  it("an extra key in the object, or a type its profile does not name", async () => {
    for (const object of [{ url: "https://mastodon.example/@bob/1" }, { type: "Note" }]) {
      const { bob, status, body } = await variant((b) => ({ ...b, object: { ...(b.object as Json), ...object } }));
      await refused(body, bob, status, JSON.stringify(object));
    }
  });

  it("a type other than Delete, or an array of types", async () => {
    for (const type of ["Update", ["Delete", "Update"]]) {
      const { bob, status, body } = await variant((b) => ({ ...b, type }));
      await refused(body, bob, status, JSON.stringify(type));
    }
  });

  it("a signature in the other sender's shape", async () => {
    const { bob, status } = await world();
    // Mastodon's context with Fedify's signature (its own @context), and Kopje's with Mastodon's (none).
    await refused(await fedifySigned(mastodonDelete(bob, status), bob), bob, status);
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    const kopje = (signing as { activity: Json }).activity;
    await refused(await mastodonSigned(kopje, bob), bob, status);
  });

  it("a Kopje signature whose own @context is neither security/v1 nor identity/v1, which Fedify ignores", async () => {
    const { bob, status } = await world();
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    const signed = await fedifySigned((signing as { activity: Json }).activity, bob);
    const body = { ...signed, signature: { ...(signed.signature as Json), "@context": AS } };
    await refused(body, bob, status);
  });

  it("an object value that is not a string", async () => {
    const { bob, status, body } = await variant((b) => ({ ...b, object: { ...(b.object as Json), atomUri: 1 } }));
    await refused(body, bob, status);
  });

  it("an id whose literal spelling is not its URL's (an upper-case host)", async () => {
    const { bob, status } = await world();
    const id = `${status.replace("mastodon.example", "MASTODON.example")}#delete`;
    const body = await mastodonSigned(mastodonDelete(bob, status, id), bob);
    // The literal id is what the Worker read; the proven one is its URL's spelling.
    await refused(body, bob, status);
  });

  describe("FEP-8b32 proofs", () => {
    async function fedifyBody() {
      const { fep, web } = await world();
      const status = `${fep.actor.uri}/statuses/1`;
      const signed = await fep.fedify(`${status}#delete`, status);
      const { proof: _proof, ...unsigned } = signed;
      return { fep, web, status, signed, unsigned };
    }

    it("passes signed by the test signer, and without the proof's own @context", async () => {
      const { fep, status, unsigned } = await fedifyBody();
      expect(await proves(await fep.sign(unsigned), fep.actor, status)).toBe(true);
      expect(await proves(await fep.sign(unsigned, { omitContext: true }), fep.actor, status)).toBe(true);
    });

    it("refuses a proof with a key its sender does not write, which Fedify accepts", async () => {
      const { fep, status, unsigned } = await fedifyBody();
      const body = await fep.sign(unsigned, { extra: { nonce: "n1" } });
      await refused(body, fep.actor, status);
    });

    it("refuses a proof whose @context is not the body's, though it verifies against it", async () => {
      const { fep, status, unsigned } = await fedifyBody();
      // Signed under a prefix of the body's context, which Fedify accepts (contextStartsWith).
      const context = unsigned["@context"] as unknown[];
      const signed = await fep.sign({ ...unsigned, "@context": context.slice(0, -1) });
      const proof = { ...(signed.proof as Json), "@context": context.slice(0, -1) };
      await refused({ ...unsigned, proof }, fep.actor, status);
    });

    it("refuses a second proof, valid, invalid or of another context, in either order, and no proof", async () => {
      const { fep, status, signed, unsigned } = await fedifyBody();
      const valid = signed.proof as Json;
      const invalid = { ...valid, proofValue: `${valid.proofValue as string}1` };
      const other = { ...valid, "@context": [AS] };
      for (const second of [valid, invalid, other]) {
        expect(await proves({ ...unsigned, proof: [valid, second] }, fep.actor, status)).toBe(false);
        expect(await proves({ ...unsigned, proof: [second, valid] }, fep.actor, status)).toBe(false);
      }
      // A second copy of the valid proof, which Fedify accepts: refused by the single-proof clause alone.
      await refused({ ...unsigned, proof: [valid, valid] }, fep.actor, status);
      expect(await proves({ ...unsigned, proof: [valid] }, fep.actor, status)).toBe(true);
      expect(await proves({ ...unsigned, proof: [] }, fep.actor, status)).toBe(false);
    });

    it("refuses a proof with expires, which Fedify accepts (no profile's sender writes it)", async () => {
      const { fep, status, unsigned } = await fedifyBody();
      const body = await fep.sign(unsigned, { extra: { expires: "2099-01-01T00:00:00Z" } });
      await refused(body, fep.actor, status);
    });

    it("runs no verifier for an mldsa44-jcs-2024 proof, and one for an eddsa-jcs-2022 proof by the same author", async () => {
      const { fep, status, unsigned } = await fedifyBody();
      const control = await fep.sign(unsigned);
      const mldsa = mldsaProof(unsigned, fep.actor);
      // Fedify 2.4.5 refuses the suite before verifying anything, so the outcome alone cannot show Kopje's guard.
      expect(await fedifyAccepts(mldsa, fep.actor)).toBe(false);
      const { verifiers, calls } = countingVerifiers();
      const expected = { id: unsigned.id as string, actor: fep.actor.uri, object: status };
      expect(await verifyAuthorProof(mldsa, expected, fep.actor.document, NOW, verifiers)).toBe(false);
      expect(calls).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
      expect(await verifyAuthorProof(control, expected, fep.actor.document, NOW, verifiers)).toBe(true);
      expect(calls).toEqual({ verifyObject: 1, verifyJsonLd: 0 });
    });
  });
});

function withoutSignature(json: Json): Json {
  const { signature: _signature, ...rest } = json;
  return rest;
}

// The shape of a Fedify Delete carrying a proof, values aside: its keys, contexts and the keys of its object, proof and
// signature.
function fedifyShape(json: Json) {
  const keys = (value: unknown) => Object.keys(value as Json).toSorted();
  const proof = json.proof as Json;
  const signature = json.signature as Json | undefined;
  return {
    keys: keys(json),
    context: json["@context"],
    to: json.to,
    object: { keys: keys(json.object), type: (json.object as Json).type },
    proof: { keys: keys(proof), context: proof["@context"], type: proof.type, cryptosuite: proof.cryptosuite },
    signature: signature === undefined ? null : { keys: keys(signature), context: signature["@context"] },
  };
}

// S4, P10 (§2.J of #1969): a Delete Fedify signs with both an FEP-8b32 proof and an LD signature (sendActivity, a
// sender with an Ed25519 and an RSA key), as its author sends it or a Mastodon 5.0 forwards it from the author, and the
// same without `signature`, as a Mastodon 5.0 forwards it from a relay: proven by its proof alone, in each cohort.
describe("a Delete Fedify signs with both a proof and an LD signature (fedifyBoth*, ID-1)", () => {
  async function bodies() {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const forms = [];
    for (const before246 of [false, true]) {
      const both = await fep.both(`${status}#delete`, status, { before246 });
      const cohort = before246 ? "2.4.5" : "2.4.6";
      forms.push(
        { name: `${cohort} dual-signed`, body: both },
        { name: `${cohort} proof only`, body: withoutSignature(both) },
      );
    }
    return { fep, status, forms };
  }

  it("builds each cohort's body in the shape Fedify's sendActivity writes it (corpus.json)", async () => {
    const { forms } = await bodies();
    for (const [sender, name] of [
      ["fedify-2.4.6", "2.4.6 dual-signed"],
      ["fedify-2.4.5", "2.4.5 dual-signed"],
    ] as const) {
      const row = corpus.find((entry) => entry.sender === sender && entry.name === "Delete(Note), RSA and Ed25519");
      const built = forms.find((form) => form.name === name)!.body;
      expect(fedifyShape(built), sender).toEqual(fedifyShape(row!.received as Json));
    }
  });

  it("proves each form by one proof verification over the body without signature, no LD one, loading nothing else", async () => {
    const { fep, status, forms } = await bodies();
    for (const { name, body } of forms) {
      const fetched = network({});
      const handed = observeHandOff();
      const { verifiers, calls } = countingVerifiers();
      const expected = { id: body.id as string, actor: fep.actor.uri, object: status };
      try {
        expect(await verifyAuthorProof(body, expected, fep.actor.document, NOW, verifiers), name).toBe(true);
      } finally {
        handed.stop();
      }
      expect(calls, name).toEqual({ verifyObject: 1, verifyJsonLd: 0 });
      expect(fetched, name).not.toHaveBeenCalled();
      expect(
        handed.seen.map((h) => [h.path, h.url]),
        name,
      ).toEqual([["authorProof", `${fep.actor.uri}#ed25519-key`]]);
      vi.restoreAllMocks();
    }
  });

  it("proves a valid proof whatever the LD signature holds: its value changed, its creator another actor's", async () => {
    const { fep, status, forms } = await bodies();
    for (const { name, body } of forms.filter((form) => form.body.signature !== undefined)) {
      const signature = body.signature as Json;
      const value = signature.signatureValue as string;
      const altered = {
        ...body,
        signature: {
          ...signature,
          signatureValue: `${value[0] === "A" ? "B" : "A"}${value.slice(1)}`,
          creator: `${RELAY}/users/mallory#main-key`,
        },
      };
      // The changed value alone makes the LD signature fail; the proof alone proves the Delete.
      const changed = { ...body, signature: { ...altered.signature, creator: signature.creator } };
      expect(
        await verifyJsonLd(changed, { contextLoader: contexts, documentLoader: actorLoader(fep.actor) }),
        name,
      ).toBe(false);
      expect(await proves(altered, fep.actor, status), name).toBe(true);
    }
  });

  it("refuses a tampered proof under an LD signature made over the tampered body", async () => {
    const { fep, status, forms } = await bodies();
    for (const { name, body } of forms.filter((form) => form.body.signature !== undefined)) {
      const unsigned = withoutSignature(body);
      const tampered = { ...unsigned, proof: { ...(unsigned.proof as Json), created: "2026-11-14T00:00:00Z" } };
      const resigned = await signJsonLd(tampered, fep.actor.privateKey, new URL(fep.actor.keyId), {
        contextLoader: contexts,
      });
      const ld = {
        ...resigned,
        signature: { ...resigned.signature, "@context": (body.signature as Json)["@context"] },
      };
      // The LD signature verifies on its own; the proof does not.
      expect(await verifyJsonLd(ld, { contextLoader: contexts, documentLoader: actorLoader(fep.actor) }), name).toBe(
        true,
      );
      expect(await fedifyAccepts(withoutSignature(ld), fep.actor), name).toBe(false);
      expect(await proves(ld, fep.actor, status), name).toBe(false);
    }
  });

  it("refuses a proof by another actor's key under the author's LD signature, before any verifier runs", async () => {
    const { web, fep, status } = await world();
    const frank = await fepActor(web, "frank");
    for (const before246 of [false, true]) {
      // erin's Delete with a valid proof by frank's key, then erin's LD signature over it: its creator erin's key.
      const body = withoutSignature(withoutProof(await fep.both(`${status}#delete`, status, { before246 })));
      const signed = await fedifySigned(await frank.sign(body), fep.actor);
      expect((signed.signature as Json).creator).toBe(fep.actor.keyId);
      expect((signed.proof as Json).verificationMethod).toBe(`${frank.actor.uri}#ed25519-key`);
      const { verifiers, calls } = countingVerifiers();
      const expected = { id: signed.id as string, actor: fep.actor.uri, object: status };
      expect(await verifyAuthorProof(signed, expected, fep.actor.document, NOW, verifiers)).toBe(false);
      expect(calls).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
      // The same body proven by erin's own key passes.
      const own = await fedifySigned(await fep.sign(body), fep.actor);
      expect(await verifyAuthorProof(own, expected, fep.actor.document, NOW, verifiers)).toBe(true);
      expect(calls).toEqual({ verifyObject: 1, verifyJsonLd: 0 });
    }
  });

  it.each([
    ["a top-level key the sender does not write", (body: Json) => ({ ...body, published: "2026-11-13T00:00:00Z" })],
    [
      "a key in the Tombstone the sender does not write",
      (body: Json) => ({
        ...body,
        object: { ...(body.object as Json), name: "deleted" },
      }),
    ],
  ])("refuses %s, its proof and LD signature valid", async (_name, change) => {
    const { fep, status, forms } = await bodies();
    for (const { name, body } of forms) {
      const changed = change(withoutSignature(withoutProof(body)));
      const proven = await fep.sign(changed, { created: (body.proof as Json).created as string });
      const signed = body.signature === undefined ? proven : await fedifySigned(proven, fep.actor);
      expect(await fedifyAccepts(withoutSignature(signed), fep.actor), name).toBe(true);
      const { verifiers, calls } = countingVerifiers();
      const expected = { id: signed.id as string, actor: fep.actor.uri, object: status };
      expect(await verifyAuthorProof(signed, expected, fep.actor.document, NOW, verifiers), name).toBe(false);
      expect(calls, name).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
    }
  });

  it.each([
    ["a key Fedify's signature does not write", (signature: Json) => ({ ...signature, nonce: "n1" })],
    ["expires", (signature: Json) => ({ ...signature, expires: "2099-01-01T00:00:00Z" })],
    ["no @context (Mastodon's shape)", ({ "@context": _context, ...signature }: Json) => signature],
    ["another type", (signature: Json) => ({ ...signature, type: "Ed25519Signature2018" })],
    [
      "a signatureValue over SIGNATURE_VALUE_MAX",
      (signature: Json) => ({
        ...signature,
        signatureValue: "A".repeat(SIGNATURE_VALUE_MAX + 1),
      }),
    ],
  ])("refuses an LD signature with %s, before any verifier runs, though the proof is valid", async (_name, change) => {
    const { fep, status, forms } = await bodies();
    for (const { name, body } of forms.filter((form) => form.body.signature !== undefined)) {
      const changed = { ...body, signature: change(body.signature as Json) };
      expect(await fedifyAccepts(withoutSignature(changed), fep.actor), name).toBe(true);
      const { verifiers, calls } = countingVerifiers();
      const expected = { id: body.id as string, actor: fep.actor.uri, object: status };
      expect(await verifyAuthorProof(changed, expected, fep.actor.document, NOW, verifiers), name).toBe(false);
      expect(calls, name).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
      expect(await verifyAuthorProof(body, expected, fep.actor.document, NOW, verifiers), name).toBe(true);
    }
  });

  it("gives the onward body of a relay: without signature for a dual-signed Delete, any other as received", async () => {
    const { bob, status } = await world();
    const { forms } = await bodies();
    for (const { name, body } of forms) {
      expect(relayedOnward(body), name).toEqual(withoutSignature(body));
      expect(relayedOnward(body), name).not.toHaveProperty("signature");
    }
    const proofOnly = forms.find((form) => form.body.signature === undefined)!.body;
    expect(relayedOnward(proofOnly)).toBe(proofOnly);
    const mastodon = await mastodonSigned(mastodonDelete(bob, status), bob);
    expect(relayedOnward(mastodon)).toBe(mastodon);
    const forwarded = mastodonForwarded(await mastodon47Signed(mastodonDelete(bob, status), bob));
    expect(relayedOnward(forwarded)).toBe(forwarded);
    // A body in no profile, signature and all, goes as received (it is never proven).
    const unknown = { ...forms[0]!.body, published: "2026-11-13T00:00:00Z" };
    expect(relayedOnward(unknown)).toBe(unknown);
  });
});

function withoutProof(json: Json): Json {
  const { proof: _proof, ...rest } = json;
  return rest;
}

// `body` with an mldsa44-jcs-2024 proof as Mastodon 4.7 verifies one (ObjectIntegrityProof.verify_mldsa44_jcs_2024: a
// single proof, its options without @context, which the verifier takes from the body), by an ML-DSA-44 key of
// `actor`; its proofValue is a multibase of no signature, since no verifier Kopje uses reaches it.
function mldsaProof(body: Json, actor: TestActor): Json {
  return {
    ...body,
    proof: {
      type: "DataIntegrityProof",
      cryptosuite: "mldsa44-jcs-2024",
      verificationMethod: `${actor.uri}#mldsa-key`,
      proofPurpose: "assertionMethod",
      created: "2026-11-13T00:00:00Z",
      proofValue: `z${"1".repeat(64)}`,
    },
  };
}

// Fedify's verifiers of an LD signature and an FEP-8b32 proof, each call counted.
function countingVerifiers() {
  const calls = { verifyObject: 0, verifyJsonLd: 0 };
  const verifiers: ProofVerifiers = {
    verifyObject: ((...args: Parameters<typeof verifyObject>) => {
      calls.verifyObject++;
      return verifyObject(...args);
    }) as typeof verifyObject,
    verifyJsonLd: (...args: Parameters<typeof verifyJsonLd>) => {
      calls.verifyJsonLd++;
      return verifyJsonLd(...args);
    },
  };
  return { verifiers, calls };
}

describe("each exploit found against the proof is refused (ID-1)", () => {
  it("a type the context maps to nothing (round 1)", async () => {
    const { bob, status } = await world();
    const { type: _type, ...untyped } = mastodonDelete(bob, status);
    const signed = await mastodonSigned(untyped, bob);
    const relayed = { ...signed, "@context": [...(signed["@context"] as unknown[]), { type: null }], type: "Delete" };
    expect(await proves(relayed, bob, status)).toBe(false);
  });

  it("a signed Update read as a Delete through a nested signature (round 2)", async () => {
    const { bob, status } = await world();
    const edit = {
      "@context": [AS, SECURITY],
      id: `${status}#updates/1`,
      type: "Update",
      actor: bob.uri,
      to: [PUBLIC],
      object: { id: status, type: "Note", attributedTo: bob.uri, content: "<p>edited</p>", to: [PUBLIC] },
    };
    const signed = await mastodonSigned(edit, bob);
    const nest = { Delete: "as:Update", signature: "@nest", RsaSignature2017: "as:Delete" };
    const relayed = { ...signed, "@context": [...(signed["@context"] as unknown[]), nest], type: "Delete" };
    expect(await proves(relayed, bob, status)).toBe(false);
  });

  it("an FEP context appended to the body only (round 2)", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const like = await fep.sign({
      "@context": [AS, "https://w3id.org/security/data-integrity/v1", { Delete: "as:Like" }],
      id: `${fep.actor.uri}#likes/1`,
      type: "Delete",
      actor: fep.actor.uri,
      object: status,
    });
    const appended = { ...like, "@context": [...(like["@context"] as unknown[]), { Delete: "as:Delete" }] };
    expect(await proves(appended, fep.actor, status)).toBe(false);
  });

  it("a fake proof typed Emoji through a nested proof (round 3)", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const signed = await fep.fedify(`${status}#delete`, status);
    const relayed = {
      ...signed,
      "@context": [...(signed["@context"] as unknown[]), { proof: "@nest" }],
      proof: { type: "Emoji", name: ":x:" },
    };
    expect(await proves(relayed, fep.actor, status)).toBe(false);
  });

  it("a proof under an alias (round 3)", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const { proof, ...signed } = await fep.fedify(`${status}#delete`, status);
    const relayed = {
      ...signed,
      "@context": [...(signed["@context"] as unknown[]), { sig: { "@id": "https://w3id.org/security#proof" } }],
      sig: proof,
    };
    expect(await proves(relayed, fep.actor, status)).toBe(false);
  });

  it("a remote context, never fetched (round 3)", async () => {
    const { bob, status } = await world();
    const remote = `${RELAY}/context.jsonld`;
    const document = { "@context": { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" } };
    // Signed by a loader that serves the remote context, so the signature verifies over it.
    const loader: DocumentLoader = (url) =>
      url === remote ? Promise.resolve({ document, documentUrl: url, contextUrl: null }) : contexts(url);
    const unsigned = { ...mastodonDelete(bob, status), "@context": [AS, remote, SECURITY] };
    const body = (await signJsonLd(unsigned, bob.privateKey, new URL(bob.keyId), { contextLoader: loader })) as Json;
    const fetched = network({ [remote]: document });
    expect(await proves(body, bob, status)).toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("a typeless FEP-8b32 body (FEP-6757, plan review)", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    const { type: _type, proof: _proof, ...typeless } = await fep.fedify(`${status}#delete`, status);
    expect(await proves(await fep.sign(typeless), fep.actor, status)).toBe(false);
  });
});

describe("contexts come from the preloaded set alone (ID-1)", () => {
  it("verifies a profile's body without touching the network", async () => {
    const { bob, fep, status } = await world();
    const fetched = network({});
    expect(await proves(await mastodonSigned(mastodonDelete(bob, status), bob), bob, status)).toBe(true);
    const signed = await mastodon47Signed(mastodonDelete(bob, status), bob);
    expect(await proves(mastodonForwarded(signed, MASTODON_47_FORWARDED_CONTEXT), bob, status)).toBe(true);
    const fepStatus = `${fep.actor.uri}/statuses/1`;
    expect(await proves(await fep.fedify(`${fepStatus}#delete`, fepStatus), fep.actor, fepStatus)).toBe(true);
    expect(fetched).not.toHaveBeenCalled();
  });

  // The actor's document is read by its projection (remote-actor.ts actorProjection), which applies no context it
  // names: one that is not preloaded is never loaded, and the key it embeds proves.
  it("verifies against an actor document naming a context that is not preloaded, fetching nothing", async () => {
    const { bob, status } = await world();
    const remote = `${RELAY}/actor-context.jsonld`;
    const context = bob.document["@context"];
    const document = { ...bob.document, "@context": [...(Array.isArray(context) ? context : [context]), remote] };
    const fetched = network({ [remote]: { "@context": { ex: "https://example.org/ns#" } } });
    const body = await mastodonSigned(mastodonDelete(bob, status), bob);
    expect(
      await verifyAuthorProof(body, { id: body.id as string, actor: bob.uri, object: status }, document, NOW),
    ).toBe(true);
    expect(fetched).not.toHaveBeenCalled();
  });
});

// RES-2: the proof's actor document is read by its projection (remote-actor.ts actorProjection): no context it names
// is applied, and its keys are its first MAX_PUBLIC_KEYS legacy keys.
describe("the author proof reads its actor's document within a generous time (RES-2, ID-1)", () => {
  const GENEROUS_MS = 1_000;

  it("verifies a proof by the first of eleven keys, its document's alsoKnownAs a tree of scoped contexts, and not by the eleventh", async () => {
    const { web, bob, status } = await world();
    const other = await mastodonActor(web, "other", { key: 5 });
    const eleventh = `${bob.uri}#k10`;
    const context = [...(bob.document["@context"] as unknown[]), SCOPED];
    const document = deepest((alsoKnownAs): Json => ({
      ...bob.document,
      "@context": context,
      alsoKnownAs,
      publicKey: [
        bob.document.publicKey,
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `${bob.uri}#k${i + 1}`,
          owner: bob.uri,
          publicKeyPem: RSA_2048_PEM,
        })),
        { id: eleventh, owner: bob.uri, publicKeyPem: other.pem },
      ],
    }));
    expect(new TextEncoder().encode(JSON.stringify(document)).byteLength).toBeLessThanOrEqual(DOCUMENT_BODY_LIMIT);
    for (const [label, signer, proven] of [
      ["the first key", bob, true],
      ["the eleventh key", { ...other, keyId: eleventh }, false],
    ] as const) {
      const body = await mastodonSigned(mastodonDelete(bob, status), signer);
      const { verifiers, calls } = countingVerifiers();
      const handed = observeHandOff();
      const started = performance.now();
      let answer: boolean;
      try {
        answer = await verifyAuthorProof(
          body,
          { id: body.id as string, actor: bob.uri, object: status },
          document,
          NOW,
          verifiers,
        );
      } finally {
        handed.stop();
      }
      expect(performance.now() - started, label).toBeLessThan(GENEROUS_MS);
      // What the verifier's key loader was handed: the document's projection, its first ten keys.
      expect(handed.seen, label).toEqual([
        { path: "authorProof", url: signer.keyId, document: await actorProjection(document), contextUrl: null },
      ]);
      expect(answer, label).toBe(proven);
      // The verifier ran in both cases.
      expect(calls.verifyJsonLd, label).toBe(1);
    }
  });
});

// A Mastodon 4.4 to 4.7 holding a boost or quote forwards a signed Delete compacted under its full_context
// (ActivityPub::ProcessCollectionService, ProcessActivityService from 4.7), and a Mastodon 5.0 one it received from
// another server than its author's: the forwarded profiles accept one release line's MASTODON_NAMED_CONTEXTS and one
// object of MASTODON_CONTEXT_TERMS (src/federation/mastodon-context.ts), with the senders' keys. A Delete Mastodon 5.0
// received from its author it forwards as received, in its author's own profile.
describe("a Delete a Mastodon forwards (ID-1)", () => {
  const STAMP = (bob: TestActor, status: string) => ({
    uri: `${bob.uri}/quote_authorizations/1`,
    quoting: "https://quoter.example/notes/1",
    quoted: status,
  });
  // `body` in the form a Mastodon forwards it, under 4.7.5's context unless another is given.
  const forwarded = (body: Json, context: unknown = MASTODON_47_FORWARDED_CONTEXT) => mastodonForwarded(body, context);

  it("passes for Mastodon's and Kopje's status Deletes, under the context each Mastodon release line forwards", async () => {
    const { bob, status } = await world();
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    const kopje = await fedifySigned((signing as { activity: Json }).activity, bob);
    const mastodon = await mastodonSigned(mastodonDelete(bob, status), bob);
    for (const [release, context] of MASTODON_FORWARDED_CONTEXTS) {
      expect(await proves(mastodonForwarded(mastodon, context), bob, status), `Mastodon's, ${release}`).toBe(true);
      expect(await proves(mastodonForwarded(kopje, context), bob, status), `Kopje's, ${release}`).toBe(true);
    }
  });

  it("passes for Mastodon 4.7's status Delete, signed with expires, under each forwarded context", async () => {
    const { bob, status } = await world();
    const signed = await mastodon47Signed(mastodonDelete(bob, status), bob);
    for (const [release, context] of MASTODON_FORWARDED_CONTEXTS) {
      expect(await proves(mastodonForwarded(signed, context), bob, status), release).toBe(true);
    }
  });

  it("passes for Mastodon's and Kopje's stamp Deletes, under the context each Mastodon release line forwards", async () => {
    const { bob, status } = await world();
    const stamp = STAMP(bob, status);
    const bodies = [
      ["Mastodon's stamp", await mastodonSigned(mastodonStampDelete(bob, stamp), bob)],
      ["Mastodon 4.7's stamp, with expires", await mastodon47Signed(mastodonStampDelete(bob, stamp), bob)],
      ["Kopje's stamp", await fedifySigned(stampDeleteActivity(bob.uri, stamp.uri), bob)],
    ] as const;
    for (const [name, body] of bodies) {
      for (const [release, context] of MASTODON_FORWARDED_CONTEXTS) {
        expect(await proves(mastodonForwarded(body, context), bob, stamp.uri), `${name}, ${release}`).toBe(true);
      }
    }
  });

  it("passes for each sender's Delete as Mastodon 5.0 forwards it from another forwarder: compacted, not patched", async () => {
    const { bob, status } = await world();
    const stamp = STAMP(bob, status);
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    const bodies = [
      ["Mastodon's status", await mastodon47Signed(mastodonDelete(bob, status), bob), status],
      ["Kopje's status", await fedifySigned((signing as { activity: Json }).activity, bob), status],
      ["Mastodon's stamp", await mastodon47Signed(mastodonStampDelete(bob, stamp), bob), stamp.uri],
      ["Kopje's stamp", await fedifySigned(stampDeleteActivity(bob.uri, stamp.uri), bob), stamp.uri],
    ] as const;
    for (const [name, signed, object] of bodies) {
      const body = await mastodon50Reforwarded(mastodonForwarded(signed, MASTODON_477_FORWARDED_CONTEXT));
      expect(body.to, name).toBe("as:Public");
      expect(await proves(body, bob, object), name).toBe(true);
    }
  });

  // Each signed in its forwarded form, so that Fedify alone accepts it: the stamp profiles' own clauses refuse it.
  it.each([
    [
      "Mastodon's stamp with one more key in its QuoteAuthorization",
      (bob: TestActor, status: string) => {
        const body = mastodonStampDelete(bob, STAMP(bob, status));
        return mastodonSigned(
          { ...forwarded(body), object: { ...(body.object as Json), published: "2026-11-13T00:00:00Z" } },
          bob,
        );
      },
    ],
    [
      "Mastodon's stamp with the object's type Tombstone",
      (bob: TestActor, status: string) => {
        const body = mastodonStampDelete(bob, STAMP(bob, status));
        return mastodonSigned({ ...forwarded(body), object: { ...(body.object as Json), type: "Tombstone" } }, bob);
      },
    ],
    [
      "a Fedify-form signature over Mastodon's stamp, its QuoteAuthorization embedded",
      (bob: TestActor, status: string) => fedifySigned(forwarded(mastodonStampDelete(bob, STAMP(bob, status))), bob),
    ],
    [
      "a Mastodon-form signature over Kopje's stamp, its object an IRI",
      (bob: TestActor, status: string) =>
        mastodonSigned(forwarded(stampDeleteActivity(bob.uri, STAMP(bob, status).uri)), bob),
    ],
    [
      "Mastodon's stamp with a cc",
      (bob: TestActor, status: string) =>
        mastodonSigned({ ...forwarded(mastodonStampDelete(bob, STAMP(bob, status))), cc: [PUBLIC] }, bob),
    ],
    [
      "Mastodon's stamp under the 4.7 sequence whose object redefines interactingObject as as:object",
      (bob: TestActor, status: string) => {
        const context = [
          ...MASTODON_47_FORWARDED_CONTEXT.slice(0, -1),
          { ...EXTENSIONS_46, interactingObject: { "@id": "as:object", "@type": "@id" } },
        ];
        return mastodonSigned(forwarded(mastodonStampDelete(bob, STAMP(bob, status)), context), bob);
      },
    ],
  ])("refuses a forwarded stamp Delete not in its sender's form: %s", async (_name, build) => {
    const { bob, status } = await world();
    await refused(await build(bob, status), bob, STAMP(bob, status).uri);
  });

  it("passes with only ostatus and atomUri inline, the terms of the author's own context", async () => {
    const { bob, status } = await world();
    const signed = await mastodonSigned(mastodonDelete(bob, status), bob);
    const atom = { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" };
    for (const named of MASTODON_NAMED_CONTEXTS) {
      expect(await proves(mastodonForwarded(signed, [...named, atom]), bob, status), named.join(" ")).toBe(true);
    }
  });

  // Each signed in its forwarded form, so that Fedify alone accepts it (its verifier drops the undefined key's statement
  // from the graph it hashes, as the signer did); the same body with the term defined proves.
  it.each([
    ["status Delete whose @context leaves atomUri undefined, as Mastodon 4.7.7", "atomUri", false],
    ["stamp Delete whose @context leaves interactingObject undefined, as Mastodon 4.7.7", "interactingObject", true],
  ] as const)("refuses a forwarded %s", async (_name, term, isStamp) => {
    const { bob, status } = await world();
    const stamp = STAMP(bob, status);
    const body = isStamp ? mastodonStampDelete(bob, stamp) : mastodonDelete(bob, status);
    const object = isStamp ? stamp.uri : status;
    const sign = (context: unknown) => mastodon47Signed(forwarded(body, context), bob, { unsafe: true });
    expect(await proves(await sign(MASTODON_47_FORWARDED_CONTEXT), bob, object)).toBe(true);
    await refused(await sign(forwardedContextWithout(term)), bob, object);
  });

  it("passes under each definition any release gave a term, under the 4.5 and the 4.7 sequences", async () => {
    const { bob, status } = await world();
    const signed = await mastodonSigned(mastodonDelete(bob, status), bob);
    const sequences = [
      [MASTODON_45_FORWARDED_CONTEXT.slice(0, -1), MASTODON_45_FORWARDED_CONTEXT.at(-1) as Json],
      [MASTODON_47_FORWARDED_CONTEXT.slice(0, -1), EXTENSIONS_46],
    ] as const;
    for (const [named, extensions] of sequences) {
      for (const [term, definitions] of Object.entries(MASTODON_CONTEXT_TERMS)) {
        for (const definition of definitions) {
          const forwarded = mastodonForwarded(signed, [...named, { ...extensions, [term]: definition }]);
          const message = `${named.length} ${term} ${JSON.stringify(definition)}`;
          expect(await proves(forwarded, bob, status), message).toBe(true);
        }
      }
    }
  }, 120_000);

  it("refuses a forward whose object id is tampered", async () => {
    const { bob, status } = await world();
    const forwarded = mastodonForwarded(await mastodonSigned(mastodonDelete(bob, status), bob));
    const other = `${status}0`;
    const tampered = { ...forwarded, object: { id: other, type: "Tombstone", atomUri: other } };
    expect(await proves(tampered, bob, other)).toBe(false);
  });

  const OBJECT_45 = MASTODON_45_FORWARDED_CONTEXT.at(-1) as Json;
  it.each([
    ["a term not on the allowlist", [AS, SECURITY, { ...OBJECT_45, extra: "as:extra" }]],
    ["an allowed term with another definition", [AS, SECURITY, { ...OBJECT_45, blurhash: "toot:other" }]],
    ["security/v1 before activitystreams", [SECURITY, AS, OBJECT_45]],
    ["activitystreams twice, no security/v1", [AS, AS, OBJECT_45]],
    ["the object first", [OBJECT_45, AS, SECURITY]],
    ["two inline objects", [AS, SECURITY, { ostatus: "http://ostatus.org#" }, { atomUri: "ostatus:atomUri" }]],
    ["webfinger before cid/v1", [AS, SECURITY, WEBFINGER, CID, EXTENSIONS_46]],
    ["cid/v1 without webfinger", [AS, SECURITY, CID, EXTENSIONS_46]],
    ["webfinger twice", [AS, SECURITY, WEBFINGER, WEBFINGER, EXTENSIONS_46]],
    [
      "the 4.6 sequence with another preloaded URL",
      [AS, SECURITY, WEBFINGER, "https://w3id.org/security/data-integrity/v1", EXTENSIONS_46],
    ],
    [
      "two objects after the 4.7 sequence",
      [AS, SECURITY, CID, WEBFINGER, { ostatus: "http://ostatus.org#" }, { atomUri: "ostatus:atomUri" }],
    ],
    ["the object before the 4.7 URLs", [EXTENSIONS_46, AS, SECURITY, CID, WEBFINGER]],
    [
      "a new term with another definition",
      [AS, SECURITY, CID, WEBFINGER, { ...EXTENSIONS_46, showFeatured: "toot:other" }],
    ],
    [
      "a term not on the allowlist under the 4.7 sequence",
      [AS, SECURITY, CID, WEBFINGER, { ...EXTENSIONS_46, extra: "as:extra" }],
    ],
  ])("refuses %s", async (_name, context) => {
    const { bob, status } = await world();
    const forwarded = mastodonForwarded(await mastodonSigned(mastodonDelete(bob, status), bob), context);
    await refused(forwarded, bob, status);
  });

  it("allows no term that is, or aliases, one the decision reads, in the list, webfinger or cid/v1", () => {
    // The keys and classes the decision reads, and what they expand to.
    const decision = new Set([
      "id",
      "type",
      "actor",
      "object",
      "to",
      "cc",
      "signature",
      "proof",
      "Delete",
      "Tombstone",
    ]);
    const forbidden = new Set([
      `${AS}#actor`,
      `${AS}#object`,
      `${AS}#to`,
      `${AS}#cc`,
      `${AS}#Delete`,
      `${AS}#Tombstone`,
      "https://w3id.org/security#signature",
      "https://w3id.org/security#proof",
    ]);
    // The keys and types a profile body may carry at any level (author-proof.ts PROFILES), none of which may bring a
    // scoped context into it.
    const profileNames = new Set(
      [
        ["@context", "id", "type", "actor", "object", "to", "cc", "signature", "proof", "atomUri"],
        ["attributedTo", "interactingObject", "interactionTarget", "creator", "created", "expires", "signatureValue"],
        ["cryptosuite", "verificationMethod", "proofPurpose", "proofValue"],
        ["Delete", "Tombstone", "QuoteAuthorization", "RsaSignature2017", "DataIntegrityProof"],
      ].flat(),
    );
    const defined = (url: string): Json => {
      const context = (preloadedContexts[url] as { "@context": unknown })["@context"];
      const entries: unknown[] = Array.isArray(context) ? context : [context];
      return Object.assign({}, ...entries.filter((c): c is Json => typeof c === "object" && c !== null)) as Json;
    };
    const asTerms = (url: string) =>
      Object.fromEntries(
        Object.entries(defined(url))
          .filter(([term]) => term !== "@protected")
          .map(([term, definition]) => [term, [definition]]),
      ) as Record<string, readonly unknown[]>;
    // Prefixes: those a term defines as an IRI ending in # or /, in any context checked, and activitystreams' and
    // security/v1's.
    const prefixes: Record<string, string> = { as: `${AS}#`, sec: "https://w3id.org/security#" };
    const sets = { list: MASTODON_CONTEXT_TERMS, [WEBFINGER]: asTerms(WEBFINGER), [CID]: asTerms(CID) };
    for (const terms of Object.values(sets)) {
      for (const [term, definitions] of Object.entries(terms)) {
        for (const definition of definitions) {
          if (typeof definition === "string" && /^https?:\/\/.*[#/]$/.test(definition)) {
            prefixes[term] = definition;
          }
        }
      }
    }
    const expand = (iri: string) => {
      const colon = iri.indexOf(":");
      const prefix = colon === -1 ? undefined : prefixes[iri.slice(0, colon)];
      return prefix === undefined ? iri : prefix + iri.slice(colon + 1);
    };
    const expanded = (definition: unknown): unknown =>
      typeof definition === "string"
        ? expand(definition)
        : { ...(definition as Json), "@id": expand((definition as Json)["@id"] as string) };
    // What activitystreams, security/v1, webfinger and cid/v1 define, each term compared after expansion.
    const inheritedFrom = (urls: string[]): Json => Object.assign({}, ...urls.map((url) => defined(url))) as Json;
    // Every violation of the rule among `terms`, which come after `before`; `datatypes` admits a datatype IRI as @type
    // (webfinger's xsd:string), and `scoped` the terms whose definition may carry a scoped context.
    const violations = (
      terms: Record<string, readonly unknown[]>,
      before: string[],
      options: { datatypes?: boolean; scoped?: readonly string[] } = {},
    ): string[] => {
      const inherited = inheritedFrom(before);
      const found: string[] = [];
      const check = (ok: boolean, what: string) => {
        if (!ok) {
          found.push(what);
        }
      };
      for (const [term, definitions] of Object.entries(terms)) {
        for (const definition of definitions) {
          const label = `${term} ${JSON.stringify(definition)}`;
          if (term === "id" || term === "type") {
            check(definition === `@${term}`, `${label}: id and type only as @id and @type`);
            continue;
          }
          check(!decision.has(term) && !term.startsWith("@") && !term.includes(":"), `${label}: a decision term`);
          const id = typeof definition === "string" ? definition : (definition as Json)["@id"];
          check(typeof id === "string", `${label}: no @id`);
          check(!(id as string).startsWith("@") && !forbidden.has(expand(id as string)), `${label}: aliases one`);
          if (typeof definition === "object") {
            const { "@type": type, "@container": container, "@context": scoped, ...rest } = definition as Json;
            check(
              Object.keys(rest).every((k) => k === "@id"),
              `${label}: another keyword`,
            );
            const datatype = options.datatypes === true && typeof type === "string" && !type.startsWith("@");
            check(type === undefined || type === "@id" || datatype, `${label}: @type`);
            check(container === undefined || container === "@set" || container === "@list", `${label}: @container`);
            check(scoped === undefined || options.scoped?.includes(term) === true, `${label}: a scoped context`);
          }
          if (Object.hasOwn(inherited, term)) {
            check(
              JSON.stringify(expanded(definition)) === JSON.stringify(expanded(inherited[term])),
              `${label}: not as ${JSON.stringify(inherited[term])}`,
            );
          }
        }
      }
      return found;
    };
    // cid/v1's scoped contexts sit under `service`, `Multikey` and `JsonWebKey`, none a key or type a profile allows.
    const scoped = ["service", "Multikey", "JsonWebKey"];
    expect(scoped.filter((name) => profileNames.has(name))).toEqual([]);
    expect(violations(MASTODON_CONTEXT_TERMS, [AS, SECURITY, CID, WEBFINGER])).toEqual([]);
    expect(violations(sets[CID], [AS, SECURITY], { scoped })).toEqual([]);
    expect(violations(sets[WEBFINGER], [AS, SECURITY, CID], { datatypes: true })).toEqual([]);
    expect(
      Object.keys(sets[CID]).filter((term) => (defined(CID)[term] as Json | undefined)?.["@context"] !== undefined),
    ).toEqual(scoped);
    // The check flags an alias of a decision term, and a scoped context elsewhere.
    expect(violations({ actor: ["as:object"] }, [AS, SECURITY])).not.toEqual([]);
    expect(violations({ sensitive: ["as:object"] }, [AS, SECURITY])).not.toEqual([]);
    expect(violations({ service: [{ "@id": "as:service", "@context": {} }] }, [AS, SECURITY])).not.toEqual([]);
  });
});

// LinkedDataSignature#sign! writes `expires` from 4.7.0 (two days after `created`): a Mastodon signature may carry it,
// in that form, and it is judged at the time the request reached the inbox (receivedAt), as Mastodon's verify_actor!
// refuses a past one. Fedify covers it with the signature but compares it with no clock.
describe("a Mastodon signature's expires (ID-1, OPS-1)", () => {
  it("refuses an expires one second earlier than receivedAt, and passes one equal to it", async () => {
    const { bob, status } = await world();
    const body = await mastodon47Signed(mastodonDelete(bob, status), bob, {
      created: signTime(NOW - 2 * DAY),
      expires: signTime(NOW),
    });
    await refused(body, bob, status, "a second later", NOW + 1000);
    expect(await proves(body, bob, status, NOW)).toBe(true);
    const forwarded = mastodonForwarded(body, MASTODON_47_FORWARDED_CONTEXT);
    await refused(forwarded, bob, status, "forwarded, a second later", NOW + 1000);
    expect(await proves(forwarded, bob, status, NOW)).toBe(true);
  });

  it.each([
    ["with milliseconds", "2026-10-14T00:00:00.000Z"],
    ["with an offset", "2026-10-14T00:00:00+00:00"],
    ["no valid instant", "2027-02-30T00:00:00Z"],
    ["a number", Date.parse("2026-10-14T00:00:00Z") / 1000],
  ])("refuses an expires not in sign!'s form: %s", async (_name, expires) => {
    const { bob, status } = await world();
    const body = await mastodon47Signed(mastodonDelete(bob, status), bob, { expires });
    await refused(body, bob, status);
  });

  it("refuses expires on a signature in Fedify's form", async () => {
    const { bob, status } = await world();
    const signing = deleteSigning({ uri: status, actorUri: bob.uri, visibility: "public" });
    const signed = await mastodon47Signed((signing as { activity: Json }).activity, bob);
    const body = { ...signed, signature: { "@context": IDENTITY, ...(signed.signature as Json) } };
    await refused(body, bob, status);
    // Without expires, the same body in Fedify's form passes.
    expect(await proves(await fedifySigned((signing as { activity: Json }).activity, bob), bob, status)).toBe(true);
  });

  // The actor document is served to Fedify only through the loader its key lookup calls, so its reads witness whether
  // Fedify's verification ran.
  it("runs no Fedify verification for an expired proof", async () => {
    const { bob, status } = await world();
    const counted = () => {
      let reads = 0;
      const count = () => reads++;
      const document = new Proxy(bob.document, {
        get: (target, key, receiver) => (count(), Reflect.get(target, key, receiver) as unknown),
        has: (target, key) => (count(), Reflect.has(target, key)),
        ownKeys: (target) => (count(), Reflect.ownKeys(target)),
        getOwnPropertyDescriptor: (target, key) => (count(), Reflect.getOwnPropertyDescriptor(target, key)),
      });
      return { document, reads: () => reads };
    };
    const expected = (body: Json) => ({ id: body.id as string, actor: bob.uri, object: status });
    const expired = await mastodon47Signed(mastodonDelete(bob, status), bob, { expires: signTime(NOW - 1000) });
    expect(await fedifyAccepts(expired, bob)).toBe(true);
    const refusedCount = counted();
    expect(await verifyAuthorProof(expired, expected(expired), refusedCount.document, NOW)).toBe(false);
    expect(refusedCount.reads()).toBe(0);
    const valid = await mastodon47Signed(mastodonDelete(bob, status), bob);
    const control = counted();
    expect(await verifyAuthorProof(valid, expected(valid), control.document, NOW)).toBe(true);
    expect(control.reads()).toBeGreaterThan(0);
  });
});

// A signature whose expires is changed, added or removed after signing, without signing again: Fedify hashes the
// signature's options with expires under identity/v1, so it fails, and verifyAuthorProof refuses it with it.
describe("a signature altered after signing (ID-1)", () => {
  it.each([
    ["Mastodon 4.7's own form", (signed: Json) => signed],
    ["its 4.7.5 forward", (signed: Json) => mastodonForwarded(signed, MASTODON_47_FORWARDED_CONTEXT)],
  ])("is refused by Fedify and by verifyAuthorProof: %s", async (_name, form) => {
    const { bob, status } = await world();
    const withExpires = form(await mastodon47Signed(mastodonDelete(bob, status), bob));
    const without = form(await mastodonSigned(mastodonDelete(bob, status), bob));
    for (const control of [withExpires, without]) {
      expect(await fedifyAccepts(control, bob)).toBe(true);
      expect(await proves(control, bob, status)).toBe(true);
    }
    const signature = withExpires.signature as Json;
    const { expires: _expires, ...removed } = signature;
    await forged(
      { ...withExpires, signature: { ...signature, expires: signTime(NOW + 3 * DAY) } },
      bob,
      status,
      "changed",
    );
    await forged({ ...withExpires, signature: removed }, bob, status, "removed");
    const added = { ...(without.signature as Json), expires: signTime(NOW + 2 * DAY) };
    await forged({ ...without, signature: added }, bob, status, "added");
  });
});

// #1672: Fedify parses an actor document whose icon or followers is not of the type it expects only in the view
// Kopje hands it (federation/remote-actor.ts actorProjection), so the author proof's key is found in that view, as
// the HTTP signature's is, and is still one the actor's document embeds.
describe("the author proof reads the actor's document as the HTTP signature does (#1672, ID-1)", () => {
  // erin of fepActor (an RSA key for HTTP and LD signatures, an Ed25519 Multikey for FEP-8b32 proofs), her document's
  // icon and followers typed Document, served on `web`.
  async function documentActor(web: RemoteWeb, username = "erin") {
    const fep = await fepActor(web, username);
    const { uri } = fep.actor;
    const document: Json = {
      ...fep.actor.document,
      icon: { type: "Document", mediaType: "image/png", url: `${uri}/avatar.png` },
      followers: { type: "Document", id: `${uri}/followers` },
    };
    web.serve(uri, document);
    return { ...fep, actor: { ...fep.actor, document } };
  }

  // erin's Deletes of `status`, one in each proof form: Mastodon's RsaSignature2017, and Fedify's FEP-8b32 proof.
  async function deletes(erin: Awaited<ReturnType<typeof documentActor>>, status: string): Promise<[string, Json][]> {
    return [
      [
        "LD signature",
        await mastodonSigned(mastodonDelete(erin.actor, status, `${status}#delete-${nextId()}`), erin.actor),
      ],
      ["FEP-8b32 proof", await erin.fedify(`${status}#delete-${nextId()}`, status)],
    ];
  }

  it("proves a Delete by an actor whose icon is a Document, in both proof forms", async () => {
    const web = new RemoteWeb();
    const erin = await documentActor(web);
    const status = `${erin.actor.uri}/statuses/1`;
    for (const [form, body] of await deletes(erin, status)) {
      expect(await proves(body, erin.actor, status), form).toBe(true);
    }
    // Through the inbox: relayed by dan, the Delete applies; as her own, it is proven, so it is forwarded through
    // alice's boost of the status (inbox.ts recordForwards).
    for (const index of [0, 1]) {
      for (const route of ["relayed", "own"] as const) {
        const t = await setup();
        const author = await documentActor(t.web);
        await followed(t, author.actor);
        const note = mastodonNote(author.actor);
        expect(await t.post(author.actor, create(author.actor, note))).toBe(202);
        const [row] = await sql<{ id: string }>(t.store, "SELECT id FROM statuses WHERE uri = ?", note.id);
        const boosted = await t.request(
          `/api/v1/statuses/${row!.id}/reblog`,
          bearer(t.tokens.alice, { method: "POST" }),
        );
        expect(boosted.status).toBe(200);
        const [form, body] = (await deletes(author, note.id))[index]!;
        const dan = await mastodonActor(t.web, "dan", { origin: RELAY, key: 6 });
        const { status: answered, refused: logged } = await loggedRefusals(() =>
          t.post(route === "relayed" ? dan : author.actor, body),
        );
        expect({ answered, logged }, `${form}, ${route}`).toEqual({ answered: 202, logged: [] });
        await settle(t.store);
        expect(await sql(t.store, "SELECT id FROM statuses WHERE uri = ?", note.id), `${form}, ${route}`).toEqual([]);
        if (route === "own") {
          const forwards = await sql(
            t.store,
            "SELECT account_id FROM outbound_activities WHERE object_uri = ?",
            forwardSubject(note.id),
          );
          expect(forwards, form).toEqual([{ account_id: ALICE }]);
        }
      }
    }
  }, 60_000);

  it("verifies a proof by an actor with as:image a Document (#1709)", async () => {
    const web = new RemoteWeb();
    const fep = await fepActor(web, "spelled");
    const header = { type: "Document", mediaType: "image/png", url: `${fep.actor.uri}/header.png` };
    const document: Json = { ...fep.actor.document, "as:image": header };
    web.serve(fep.actor.uri, document);
    const erin = { ...fep, actor: { ...fep.actor, document } };
    const status = `${erin.actor.uri}/statuses/1`;
    for (const [form, body] of await deletes(erin, status)) {
      // Fedify alone, given the document as served, refuses it.
      expect(await fedifyAccepts(body, erin.actor), form).toBe(false);
      expect(await proves(body, erin.actor, status), form).toBe(true);
    }
  });

  it("refuses a proof by a key the actor does not embed", async () => {
    const web = new RemoteWeb();
    const erin = await documentActor(web);
    const other = await fepActor(web, "other");
    const status = `${erin.actor.uri}/statuses/1`;
    // Keys at erin's URL that her document does not embed: other's RSA and Ed25519 keys.
    const rsaId = `${erin.actor.uri}#other-key`;
    const edId = `${erin.actor.uri}#other-ed25519-key`;
    const ld = await mastodonSigned(mastodonDelete(erin.actor, status), { ...other.actor, keyId: rsaId });
    const { proof: _proof, ...unsigned } = await erin.fedify(`${status}#delete`, status);
    const fep = await other.sign(unsigned, { extra: { verificationMethod: edId } });
    // A document of erin's that embeds them, without the members Fedify refuses, which the network answers: a
    // verification that read anything but the document it was given would find them, and Fedify alone, given it,
    // accepts both.
    const multikey = [other.actor.document.assertionMethod].flat()[0] as Json;
    const embedding = {
      ...(await actorProjection(erin.actor.document)),
      publicKey: [erin.actor.document.publicKey, { id: rsaId, owner: erin.actor.uri, publicKeyPem: other.actor.pem }],
      assertionMethod: [erin.actor.document.assertionMethod, { ...multikey, id: edId, controller: erin.actor.uri }],
    };
    const fetched = network({ [erin.actor.uri]: embedding });
    for (const [form, body] of [
      ["LD signature", ld],
      ["FEP-8b32 proof", fep],
    ] as const) {
      expect(await fedifyAccepts(body, { ...erin.actor, document: embedding }), form).toBe(true);
      expect(await proves(body, erin.actor, status), form).toBe(false);
    }
    expect(fetched).not.toHaveBeenCalled();
    // A key id at another actor is refused before any verifier runs.
    const { verifiers, calls } = countingVerifiers();
    for (const body of [
      await mastodonSigned(mastodonDelete(erin.actor, status), other.actor),
      await other.sign(unsigned),
    ]) {
      const expected = { id: body.id as string, actor: erin.actor.uri, object: status };
      expect(await verifyAuthorProof(body, expected, erin.actor.document, NOW, verifiers)).toBe(false);
    }
    expect(calls).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
    // The control: erin's own proofs run each verifier once and pass.
    for (const [, body] of await deletes(erin, status)) {
      const expected = { id: body.id as string, actor: erin.actor.uri, object: status };
      expect(await verifyAuthorProof(body, expected, erin.actor.document, NOW, verifiers)).toBe(true);
    }
    expect(calls).toEqual({ verifyObject: 1, verifyJsonLd: 1 });
  });
});

// RES-2: a signatureValue past SIGNATURE_VALUE_MAX or a proofValue past PROOF_VALUE_MAX is refused with the profile,
// before the actor's document is read and before any verifier runs; the longest valid one of each verifies.
describe("a signatureValue or proofValue longer than any valid one is refused (RES-2)", () => {
  // The DER SPKI of an RSA public key whose modulus has `bits` bits (the top one set, odd) and exponent 65537, as PEM.
  function rsaPublicPem(bits: number): string {
    const der = (tag: number, body: number[]): number[] => {
      const n = body.length;
      const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
      return [tag, ...length, ...body];
    };
    const modulus = Array.from(crypto.getRandomValues(new Uint8Array(bits / 8)));
    modulus[0]! |= 0x80;
    modulus[modulus.length - 1]! |= 1;
    const key = der(0x30, [...der(0x02, [0, ...modulus]), ...der(0x02, [1, 0, 1])]);
    const rsaEncryption = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
    const spki = der(0x30, [...der(0x30, rsaEncryption), ...der(0x03, [0, ...key])]);
    const base64 = btoa(String.fromCharCode(...spki));
    return `-----BEGIN PUBLIC KEY-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
  }

  it("derives SIGNATURE_VALUE_MAX from the largest RSA key the runtime imports", async () => {
    await expect(importPem(rsaPublicPem(16_384))).resolves.toBeDefined();
    await expect(importPem(rsaPublicPem(16_392))).rejects.toThrow("Invalid SPKI input.");
    // An RSA-16384 signature is 2,048 bytes, its padded base64 that many characters.
    expect(Math.ceil(2048 / 3) * 4).toBe(SIGNATURE_VALUE_MAX);
    expect((RSA_16384_DELETE.signature as Json).signatureValue).toHaveLength(SIGNATURE_VALUE_MAX);
  });

  it("derives PROOF_VALUE_MAX from the longest base58btc of an Ed25519 signature's 64 bytes", () => {
    const multibase = (bytes: Uint8Array) => new TextDecoder().decode(encodeMultibase("base58btc", bytes));
    expect(multibase(new Uint8Array(64).fill(0xff))).toHaveLength(PROOF_VALUE_MAX);
    // Each leading zero byte is one digit, the bytes after it at their largest.
    for (let zeros = 0; zeros <= 64; zeros++) {
      const bytes = new Uint8Array(64).fill(0xff).fill(0, 0, zeros);
      expect(multibase(bytes).length, `${zeros} leading zeros`).toBeLessThanOrEqual(PROOF_VALUE_MAX);
    }
  });

  // The actor's document, counting every read of its members: none when the body is refused before it is projected.
  function watched(document: Json): { document: Json; reads: () => number } {
    let reads = 0;
    const count = <T>(value: T): T => {
      reads++;
      return value;
    };
    const proxy = new Proxy(document, {
      get: (target, key) => count<unknown>(Reflect.get(target, key)),
      has: (target, key) => count(Reflect.has(target, key)),
      ownKeys: (target) => count(Reflect.ownKeys(target)),
    });
    return { document: proxy, reads: () => reads };
  }

  async function largestKeyActor(): Promise<{ max: TestActor; status: string }> {
    const web = new RemoteWeb();
    const uri = `${MASTODON}/users/max`;
    const max = await mastodonActor(web, "max", {
      extra: { publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: RSA_16384_PEM } },
    });
    return { max, status: `${uri}/statuses/1` };
  }

  it("verifies an LD signature by an RSA-16384 key, and refuses one character more before any verifier", async () => {
    const { max, status } = await largestKeyActor();
    const expected = { id: RSA_16384_DELETE.id as string, actor: max.uri, object: status };
    const signature = RSA_16384_DELETE.signature as Json;
    const value = signature.signatureValue as string;
    const { verifiers, calls } = countingVerifiers();
    // At SIGNATURE_VALUE_MAX, and without its padding, as Fedify also decodes it.
    for (const signatureValue of [value, value.replace(/=+$/, "")]) {
      const body = { ...RSA_16384_DELETE, signature: { ...signature, signatureValue } };
      expect(await verifyAuthorProof(body, expected, max.document, NOW, verifiers), `${signatureValue.length}`).toBe(
        true,
      );
    }
    expect(calls).toEqual({ verifyObject: 0, verifyJsonLd: 2 });
    const past = { ...RSA_16384_DELETE, signature: { ...signature, signatureValue: `${value}A` } };
    const document = watched(max.document);
    expect(await verifyAuthorProof(past, expected, document.document, NOW, verifiers)).toBe(false);
    expect(calls).toEqual({ verifyObject: 0, verifyJsonLd: 2 });
    expect(document.reads()).toBe(0);
  });

  it("verifies a proof whose proofValue is PROOF_VALUE_MAX long; past it, refused before any verifier", async () => {
    const { fep } = await world();
    const status = `${fep.actor.uri}/statuses/1`;
    // An Ed25519 signature's base58btc is 88 digits for most signatures: the first such of at most 32 Deletes.
    let signed: Json | undefined;
    for (let i = 0; signed === undefined && i < 32; i++) {
      const body = await fep.fedify(`${status}#delete-${i}`, status);
      signed = ((body.proof as Json).proofValue as string).length === PROOF_VALUE_MAX ? body : undefined;
    }
    if (signed === undefined) {
      throw new Error("no proofValue of PROOF_VALUE_MAX characters");
    }
    const proof = signed.proof as Json;
    const expected = { id: signed.id as string, actor: fep.actor.uri, object: status };
    const { verifiers, calls } = countingVerifiers();
    expect(await verifyAuthorProof(signed, expected, fep.actor.document, NOW, verifiers)).toBe(true);
    expect(calls).toEqual({ verifyObject: 1, verifyJsonLd: 0 });
    // At the limit, not a signature: the verifier runs and refuses it.
    const other = `z${"z".repeat(PROOF_VALUE_MAX - 1)}`;
    const forms = (proofValue: string) => ({ ...signed, proof: { ...proof, proofValue } });
    expect(await verifyAuthorProof(forms(other), expected, fep.actor.document, NOW, verifiers)).toBe(false);
    expect(calls).toEqual({ verifyObject: 2, verifyJsonLd: 0 });
    // One past the limit, the valid value with a digit more, alone or as the single proof of an array.
    const past = `${proof.proofValue as string}1`;
    const document = watched(fep.actor.document);
    for (const body of [forms(past), { ...signed, proof: [{ ...proof, proofValue: past }] }]) {
      expect(await verifyAuthorProof(body, expected, document.document, NOW, verifiers)).toBe(false);
    }
    expect(calls).toEqual({ verifyObject: 2, verifyJsonLd: 0 });
    expect(document.reads()).toBe(0);
  });
});

// RES-2: a Delete in its profile whose signatureValue or proofValue fills the rest of an inbound body
// (INBOX_BODY_LIMIT), within the JSON bounds, is answered within a generous time: refused by the length check, before
// any verifier or the actor's document.
describe("a signatureValue or proofValue as long as an inbound body is refused within a generous time (RES-2)", () => {
  const GENEROUS_MS = 1_000;
  const SIZES = [100_000, INBOX_BODY_LIMIT];
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  // `body` with `set` giving it the longest value of `digit` that keeps it within `size` bytes.
  function filled(body: Json, set: (value: string) => Json, digit: string, prefix: string, size: number): Json {
    const room = size - bytes(set(prefix));
    const value = `${prefix}${digit.repeat(room - (room % 4))}`;
    const out = set(value);
    expect(bytes(out)).toBeLessThanOrEqual(size);
    expect(bytes(out)).toBeGreaterThan(size - 4);
    expect(withinJsonBounds(out)).toBe(true);
    return out;
  }

  it.each(SIZES)("an LD signature's signatureValue and an FEP-8b32 proofValue, in a body of %i bytes", async (size) => {
    const { bob, fep, status } = await world();
    const fepStatus = `${fep.actor.uri}/statuses/1`;
    const ld = await mastodonSigned(mastodonDelete(bob, status), bob);
    const proven = await fep.fedify(`${fepStatus}#delete`, fepStatus);
    const cases = [
      {
        label: "signatureValue",
        actor: bob,
        object: status,
        body: filled(
          ld,
          (v) => ({ ...ld, signature: { ...(ld.signature as Json), signatureValue: v } }),
          "A",
          "",
          size,
        ),
      },
      {
        label: "proofValue",
        actor: fep.actor,
        object: fepStatus,
        body: filled(
          proven,
          (v) => ({ ...proven, proof: { ...(proven.proof as Json), proofValue: v } }),
          "2",
          "z",
          size,
        ),
      },
    ];
    for (const { label, actor, object, body } of cases) {
      const { verifiers, calls } = countingVerifiers();
      let reads = 0;
      const document = new Proxy(actor.document, {
        get: (target, key) => {
          reads++;
          return Reflect.get(target, key) as unknown;
        },
      });
      const started = performance.now();
      const answer = await verifyAuthorProof(
        body,
        { id: body.id as string, actor: actor.uri, object },
        document,
        NOW,
        verifiers,
      );
      expect(performance.now() - started, label).toBeLessThan(GENEROUS_MS);
      expect(answer, label).toBe(false);
      // Refused by the length check: no verifier ran and the actor's document was not read.
      expect(calls, label).toEqual({ verifyObject: 0, verifyJsonLd: 0 });
      expect(reads, label).toBe(0);
    }
  });
});

import { exportMultibaseKey, exportSpki } from "@fedify/fedify";
import { describe, expect, it } from "vitest";

import { sql } from "./api-helpers";
import { harness } from "./app-helpers";
import { fixtureKeyGen, LEGACY_EMPTY_KEK, seedLocalAccount } from "./federation-helpers";
import { BUILD, completeSetup, migratedStore } from "./helpers";
import {
  LOCAL,
  MISSKEY_CONTEXT,
  mastodonActor,
  misskeyActor,
  RemoteWeb,
  signedInit,
  type TestActor,
} from "./inbox-helpers";
import { ed25519Key, multikeyActor, rfc9421Init, rsaPair } from "./key-forms-helpers";

// The actor and key forms real senders write (docs/threat-model.md ID-1, RES-2), each verified cold through the inbox:
// an empty key store, a signed Follow by each key the sender signs with, the key URL Kopje asks for, the keys it stores
// and the verdict. The same as Kopje read them before it read actors through actorProjection, but for an actor whose
// instance-hosted context does not load (Pleroma's litepub), which is now read: no context it names is loaded.

type Json = Record<string, unknown>;

const AS = "https://www.w3.org/ns/activitystreams";
const SECURITY = "https://w3id.org/security/v1";
const MULTIKEY = "https://w3id.org/security/multikey/v1";
const CID = "https://www.w3.org/ns/cid/v1";
const ALICE_URI = `${LOCAL}/ap/users/alice`;

let sequence = 0;
const follow = (uri: string) => ({
  "@context": AS,
  id: `${new URL(uri).origin}/activities/p${++sequence}`,
  type: "Follow",
  actor: uri,
  object: ALICE_URI,
});

// A key a sender signs with, and the init of its signed Follow.
type Signer = { keyId: string; pem: string; sign: (activity: unknown) => Promise<RequestInit> };
type Peer = { uri: string; signers: Signer[]; contexts?: string[] };

const cavage = (actor: TestActor, keyId: string, privateKey: CryptoKey) => (activity: unknown) =>
  signedInit(actor, "/inbox", activity, { keyId, privateKey });
const rfc9421 =
  (keyId: string, privateKey: CryptoKey, algorithm: "Ed25519" | "RSASSA-PKCS1-v1_5") => (activity: unknown) =>
    rfc9421Init(keyId, privateKey, "/inbox", activity, { algorithm });

// A legacy key, an Ed25519 Multikey and an RSA Multikey of `actor`, embedded in its document as `extra` places them.
async function keysOf(actor: TestActor, index: number) {
  const ed = await ed25519Key(`${actor.uri}#ed25519-key`, index);
  const rsa = await rsaPair(10 + index);
  const rsaId = `${actor.uri}#rsa-key`;
  const multikeys = [
    {
      id: ed.keyId,
      type: "Multikey",
      controller: actor.uri,
      publicKeyMultibase: await exportMultibaseKey(ed.publicKey),
    },
    { id: rsaId, type: "Multikey", controller: actor.uri, publicKeyMultibase: await exportMultibaseKey(rsa.publicKey) },
  ];
  const signers: Signer[] = [
    { keyId: actor.keyId, pem: actor.pem, sign: cavage(actor, actor.keyId, actor.privateKey) },
    { keyId: ed.keyId, pem: ed.pem, sign: rfc9421(ed.keyId, ed.privateKey, "Ed25519") },
    { keyId: rsaId, pem: await exportSpki(rsa.publicKey), sign: rfc9421(rsaId, rsa.privateKey, "RSASSA-PKCS1-v1_5") },
  ];
  return { multikeys, signers };
}

const PEERS: Record<string, (web: RemoteWeb) => Promise<Peer>> = {
  Mastodon: async (web) => {
    const bob = await mastodonActor(web, "bob");
    return {
      uri: bob.uri,
      signers: [{ keyId: bob.keyId, pem: bob.pem, sign: cavage(bob, bob.keyId, bob.privateKey) }],
    };
  },
  // Misskey 2026: summary null without a bio, its key a document of its own at /publickey, under its envelope.
  Misskey: async (web) => {
    const neko = await misskeyActor(web, "9x0a1b2c3d", "neko", { extra: { summary: null } });
    const keyId = `${neko.uri}/publickey`;
    const key = { id: keyId, type: "Key", owner: neko.uri, publicKeyPem: neko.pem };
    web.serve(neko.uri, { ...neko.document, publicKey: key });
    web.serve(keyId, { "@context": MISSKEY_CONTEXT, ...key });
    return { uri: neko.uri, signers: [{ keyId, pem: neko.pem, sign: cavage(neko, keyId, neko.privateKey) }] };
  },
  // Mitra: name null without a display name, an RSA legacy key and RSA and Ed25519 Multikeys.
  Mitra: async (web) => {
    const mitra = await mastodonActor(web, "mitra", { origin: "https://mitra.example", key: 3 });
    const { multikeys, signers } = await keysOf(mitra, 6);
    web.serve(mitra.uri, {
      ...mitra.document,
      "@context": [AS, SECURITY, CID, "https://w3id.org/security/data-integrity/v1"],
      name: null,
      assertionMethod: multikeys,
    });
    return { uri: mitra.uri, signers };
  },
  // Pixelfed: a legacy key and assertionMethod Multikeys under its actor context.
  Pixelfed: async (web) => {
    const pix = await mastodonActor(web, "pix", { origin: "https://pixelfed.example", key: 4 });
    const { multikeys, signers } = await keysOf(pix, 7);
    web.serve(pix.uri, {
      ...pix.document,
      "@context": [AS, SECURITY, CID, { toot: "http://joinmastodon.org/ns#" }],
      assertionMethod: multikeys,
    });
    return { uri: pix.uri, signers: signers.slice(0, 2) };
  },
  // GoToSocial: its key at /main-key, a path of its own, where the actor's document is served.
  GoToSocial: async (web) => {
    const gts = await mastodonActor(web, "gts", { origin: "https://gts.example", key: 5 });
    const keyId = `${gts.uri}/main-key`;
    const document = {
      ...gts.document,
      "@context": [AS, SECURITY],
      publicKey: { id: keyId, owner: gts.uri, publicKeyPem: gts.pem },
    };
    web.serve(gts.uri, document);
    web.serve(keyId, document);
    return { uri: gts.uri, signers: [{ keyId, pem: gts.pem, sign: cavage(gts, keyId, gts.privateKey) }] };
  },
  // Fedify: an RSA legacy key, Ed25519 and RSA Multikeys (Person#toJsonLd), and a legacy key of its own document.
  Fedify: async (web) => {
    const carol = await multikeyActor(web, "carol", { origin: "https://fedify.example", key: 8 });
    const keyUrl = `${carol.actor.uri}/keys/rsa`;
    const own = await rsaPair(20);
    const pem = await exportSpki(own.publicKey);
    const key = { id: keyUrl, owner: carol.actor.uri, publicKeyPem: pem };
    web.serve(carol.actor.uri, { ...carol.document, publicKey: [carol.document.publicKey, key] });
    web.serve(keyUrl, { "@context": SECURITY, type: "CryptographicKey", ...key });
    return {
      uri: carol.actor.uri,
      signers: [
        {
          keyId: carol.actor.keyId,
          pem: carol.actor.pem,
          sign: cavage(carol.actor, carol.actor.keyId, carol.actor.privateKey),
        },
        { keyId: carol.ed.keyId, pem: carol.ed.pem, sign: rfc9421(carol.ed.keyId, carol.ed.privateKey, "Ed25519") },
        { keyId: keyUrl, pem, sign: cavage(carol.actor, keyUrl, own.privateKey) },
      ],
    };
  },
  // Pleroma and Akkoma: ActivityStreams, then the instance's own litepub context.
  "Pleroma, its litepub context served": (web) => pleroma(web, true),
};

async function pleroma(web: RemoteWeb, served: boolean): Promise<Peer> {
  const origin = "https://pleroma.example";
  const pler = await mastodonActor(web, "pler", { origin, key: 9 });
  const litepub = `${origin}/schemas/litepub-0.1.jsonld`;
  if (served) {
    web.serve(litepub, { "@context": [AS, SECURITY, { litepub: "http://litepub.social/ns#" }] }, "application/ld+json");
  } else {
    web.fail(litepub, 404);
  }
  web.serve(pler.uri, { ...pler.document, "@context": [AS, litepub, { "@language": "und" }] });
  return {
    uri: pler.uri,
    signers: [{ keyId: pler.keyId, pem: pler.pem, sign: cavage(pler, pler.keyId, pler.privateKey) }],
  };
}

async function setup() {
  const store = await migratedStore();
  await completeSetup(store);
  await seedLocalAccount(store, "kopje.test", { id: "111111111111111111", username: "alice", key: LEGACY_EMPTY_KEK });
  const web = new RemoteWeb();
  const h = harness(store, {}, BUILD, { keygen: fixtureKeyGen, loader: web.loader });
  return { store, web, send: async (init: RequestInit) => (await h.request("/inbox", init)).status };
}

// Each signer's Follow, cold: its verdict, the first URL Kopje asked for, and the key stored under the signer's id.
async function verdicts(build: (web: RemoteWeb) => Promise<Peer>) {
  const { signers } = await build(new RemoteWeb());
  const answers: Json[] = [];
  for (const [index] of signers.entries()) {
    const t = await setup();
    const peer = await build(t.web);
    const signer = peer.signers[index]!;
    expect(await sql(t.store, "SELECT key_id FROM remote_keys")).toEqual([]);
    const status = await t.send(await signer.sign(follow(peer.uri)));
    const stored = await sql<{ pem: string }>(t.store, "SELECT pem FROM remote_keys WHERE key_id = ?", signer.keyId);
    answers.push({
      keyId: signer.keyId,
      status,
      asked: t.web.fetched[0],
      stored: stored.map((row) => row.pem === signer.pem),
      follows: (await sql(t.store, "SELECT 1 AS x FROM follows")).length,
    });
  }
  return answers;
}

describe("real senders' actor and key forms, verified cold (ID-1, RES-2)", () => {
  it.each(Object.keys(PEERS))("verifies %s's signatures by each key it signs with", async (name) => {
    const answers = await verdicts(PEERS[name]!);
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) {
      // The first URL asked for is the key's document, its fragment aside.
      expect(answer, String(answer.keyId)).toEqual({
        keyId: answer.keyId,
        status: 202,
        asked: String(answer.keyId).split("#")[0],
        stored: [true],
        follows: 1,
      });
    }
  });

  // Mastodon reads no context it names (FetchRemoteActorService reads JSON): an actor whose litepub context does not
  // load is read as one whose context does.
  it("verifies Pleroma's signature when its litepub context does not load", async () => {
    const answers = await verdicts((web) => pleroma(web, false));
    expect(answers).toEqual([
      {
        keyId: `https://pleroma.example/users/pler#main-key`,
        status: 202,
        asked: "https://pleroma.example/users/pler",
        stored: [true],
        follows: 1,
      },
    ]);
  });

  // A Multikey listed only by reference, its own document under multikey/v1: not fetched, so no signature by it.
  it("refuses a signature by a Multikey listed only by reference", async () => {
    const t = await setup();
    const carol = await multikeyActor(t.web, "carol", { origin: "https://fedify.example", key: 8 });
    const reference = await ed25519Key("https://fedify.example/keys/carol", 3);
    t.web.serve(reference.keyId, {
      "@context": MULTIKEY,
      id: reference.keyId,
      type: "Multikey",
      controller: carol.actor.uri,
      publicKeyMultibase: await exportMultibaseKey(reference.publicKey),
    });
    t.web.serve(carol.actor.uri, {
      ...carol.document,
      assertionMethod: [...(carol.document.assertionMethod as Json[]), reference.keyId],
    });
    const init = await rfc9421Init(reference.keyId, reference.privateKey, "/inbox", follow(carol.actor.uri));
    expect(await t.send(init)).toBe(401);
    expect(await sql(t.store, "SELECT key_id FROM remote_keys WHERE key_id = ?", reference.keyId)).toEqual([]);
  });
});

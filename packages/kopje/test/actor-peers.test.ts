import { exportMultibaseKey, exportSpki, importSpki } from "@fedify/fedify";
import { describe, expect, it } from "vitest";

import * as remoteActor from "../src/federation/remote-actor";
import { storedDisplayName, storedText } from "../src/platform/stored-bounds";
import { sanitizeRemoteBio } from "../src/security/html";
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
// an empty key store, a signed Follow by each key the sender signs with. Each case asserts the verdict, the first URL
// Kopje asks for, the account's columns (display name, bio, inbox), every key stored (id, algorithm, SPKI), and that
// every document Fedify loads itself while verifying (actorViewLoader) is the projection of a document served. The
// same file run with the sources before actorProjection gives the same records, but for an actor whose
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
type Signer = { keyId: string; sign: (activity: unknown) => Promise<RequestInit> };
type Key = { id: string; pem: string };
type Peer = { document: Json; signers: Signer[]; keys: Key[] };

const cavage = (actor: TestActor, keyId: string, privateKey: CryptoKey) => (activity: unknown) =>
  signedInit(actor, "/inbox", activity, { keyId, privateKey });
const rfc9421 =
  (keyId: string, privateKey: CryptoKey, algorithm: "Ed25519" | "RSASSA-PKCS1-v1_5") => (activity: unknown) =>
    rfc9421Init(keyId, privateKey, "/inbox", activity, { algorithm });

// An Ed25519 Multikey and an RSA Multikey of `actor`.
async function multikeysOf(actor: TestActor, index: number) {
  const ed = await ed25519Key(`${actor.uri}#ed25519-key`, index);
  const rsa = await rsaPair(10 + index);
  const rsaId = `${actor.uri}#rsa-key`;
  const entries = [
    {
      id: ed.keyId,
      type: "Multikey",
      controller: actor.uri,
      publicKeyMultibase: await exportMultibaseKey(ed.publicKey),
    },
    { id: rsaId, type: "Multikey", controller: actor.uri, publicKeyMultibase: await exportMultibaseKey(rsa.publicKey) },
  ];
  const signers: Signer[] = [
    { keyId: ed.keyId, sign: rfc9421(ed.keyId, ed.privateKey, "Ed25519") },
    { keyId: rsaId, sign: rfc9421(rsaId, rsa.privateKey, "RSASSA-PKCS1-v1_5") },
  ];
  const keys: Key[] = [
    { id: ed.keyId, pem: ed.pem },
    { id: rsaId, pem: await exportSpki(rsa.publicKey) },
  ];
  return { entries, signers, keys };
}

const legacySigner = (actor: TestActor): Signer => ({
  keyId: actor.keyId,
  sign: cavage(actor, actor.keyId, actor.privateKey),
});

const PEERS: Record<string, (web: RemoteWeb) => Promise<Peer>> = {
  // Mastodon 4.7.5, ActivityPub::ActorSerializer.
  Mastodon: async (web) => {
    const bob = await mastodonActor(web, "bob");
    return { document: bob.document, signers: [legacySigner(bob)], keys: [{ id: bob.keyId, pem: bob.pem }] };
  },
  // Misskey (misskey-dev/misskey develop, packages/backend/src/core/activitypub/ApRendererService.ts renderPerson and
  // renderKey; ApRequestService.ts signs with the same key id): summary null without a bio, its key embedded at
  // #main-key.
  Misskey: async (web) => {
    const neko = await misskeyActor(web, "9x0a1b2c3d", "neko");
    const document = { ...neko.document, summary: null };
    web.serve(neko.uri, document);
    return { document, signers: [legacySigner(neko)], keys: [{ id: neko.keyId, pem: neko.pem }] };
  },
  // The same actor, its key a document of its own at /publickey under the actor's context (the standalone control).
  "Misskey, its key a document of its own": async (web) => {
    const neko = await misskeyActor(web, "9x0a1b2c3d", "neko");
    const keyId = `${neko.uri}/publickey`;
    const key = { id: keyId, type: "Key", owner: neko.uri, publicKeyPem: neko.pem };
    const document = { ...neko.document, summary: null, publicKey: key };
    web.serve(neko.uri, document);
    web.serve(keyId, { "@context": MISSKEY_CONTEXT, ...key });
    return {
      document,
      signers: [{ keyId, sign: cavage(neko, keyId, neko.privateKey) }],
      keys: [{ id: keyId, pem: neko.pem }],
    };
  },
  // A Mitra-style actor (not taken from Mitra's source): name null, an RSA legacy key and RSA and Ed25519 Multikeys
  // under ActivityStreams, security/v1 and cid/v1.
  Mitra: async (web) => {
    const mitra = await mastodonActor(web, "mitra", { origin: "https://mitra.example", key: 3 });
    const multikeys = await multikeysOf(mitra, 6);
    const document = {
      ...mitra.document,
      "@context": [AS, SECURITY, CID],
      name: null,
      assertionMethod: multikeys.entries,
    };
    web.serve(mitra.uri, document);
    return {
      document,
      signers: [legacySigner(mitra), ...multikeys.signers],
      keys: [{ id: mitra.keyId, pem: mitra.pem }, ...multikeys.keys],
    };
  },
  // Pixelfed (pixelfed/pixelfed dev, app/Transformer/ActivityPub/ProfileTransformer.php and
  // app/Services/ActorKeyService.php decorateActor): security/v1 and ActivityStreams, multikey/v1 appended before the
  // inline terms, which define assertionMethod; a legacy key at #main-key and Multikeys.
  Pixelfed: async (web) => {
    const pix = await mastodonActor(web, "pix", { origin: "https://pixelfed.example", key: 4 });
    const multikeys = await multikeysOf(pix, 7);
    const document = {
      ...pix.document,
      "@context": [
        SECURITY,
        AS,
        MULTIKEY,
        {
          toot: "http://joinmastodon.org/ns#",
          manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
          alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
          pixelfed: "http://pixelfed.org/ns#",
          assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id", "@container": "@set" },
        },
      ],
      assertionMethod: multikeys.entries,
    };
    web.serve(pix.uri, document);
    return {
      document,
      signers: [legacySigner(pix), multikeys.signers[0]!],
      keys: [{ id: pix.keyId, pem: pix.pem }, ...multikeys.keys],
    };
  },
  // GoToSocial (docs.gotosocial.org, federation/http_signatures, "Quirks"): its key at /main-key, where a stub of the
  // actor is served (@context, id, preferredUsername, publicKey, type; no inbox).
  GoToSocial: async (web) => {
    const gts = await mastodonActor(web, "gts", { origin: "https://gts.example", key: 5 });
    const keyId = `${gts.uri}/main-key`;
    const publicKey = { id: keyId, owner: gts.uri, publicKeyPem: gts.pem };
    const document = { ...gts.document, "@context": [SECURITY, AS], publicKey };
    web.serve(gts.uri, document);
    web.serve(keyId, { "@context": [SECURITY, AS], id: gts.uri, preferredUsername: "gts", publicKey, type: "Person" });
    return {
      document,
      signers: [{ keyId, sign: cavage(gts, keyId, gts.privateKey) }],
      keys: [{ id: keyId, pem: gts.pem }],
    };
  },
  // Friendica (friendica/friendica develop, src/Protocol/ActivityPub/Transmitter.php getProfile, under
  // src/Protocol/ActivityPub.php CONTEXT, abridged to the terms the members use): a legacy key at #main-key.
  Friendica: async (web) => {
    const fr = await mastodonActor(web, "fr", { origin: "https://friendica.example", key: 6 });
    const document = {
      "@context": [
        AS,
        SECURITY,
        {
          ostatus: "http://ostatus.org#",
          vcard: "http://www.w3.org/2006/vcard/ns#",
          litepub: "http://litepub.social/ns#",
          toot: "http://joinmastodon.org/ns#",
          manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
          discoverable: "toot:discoverable",
        },
      ],
      id: fr.uri,
      type: "Person",
      preferredUsername: "fr",
      name: "Friendica user",
      summary: "About me",
      inbox: "https://friendica.example/inbox/fr",
      endpoints: { sharedInbox: "https://friendica.example/inbox" },
      publicKey: { id: fr.keyId, owner: fr.uri, publicKeyPem: fr.pem },
    };
    web.serve(fr.uri, document);
    return { document, signers: [legacySigner(fr)], keys: [{ id: fr.keyId, pem: fr.pem }] };
  },
  // Fedify (Person#toJsonLd): an RSA legacy key, Ed25519 and RSA Multikeys, and a legacy key of its own document
  // (CryptographicKey#toJsonLd under security/v1).
  Fedify: async (web) => {
    const carol = await multikeyActor(web, "carol", { origin: "https://fedify.example", key: 8 });
    const keyUrl = `${carol.actor.uri}/keys/rsa`;
    const own = await rsaPair(20);
    const pem = await exportSpki(own.publicKey);
    const key = { id: keyUrl, owner: carol.actor.uri, publicKeyPem: pem };
    const document = { ...carol.document, publicKey: [carol.document.publicKey, key] };
    web.serve(carol.actor.uri, document);
    web.serve(keyUrl, { "@context": SECURITY, type: "CryptographicKey", ...key });
    return {
      document,
      signers: [
        legacySigner(carol.actor),
        { keyId: carol.ed.keyId, sign: rfc9421(carol.ed.keyId, carol.ed.privateKey, "Ed25519") },
        { keyId: keyUrl, sign: cavage(carol.actor, keyUrl, own.privateKey) },
      ],
      keys: [
        { id: carol.actor.keyId, pem: carol.actor.pem },
        { id: carol.ed.keyId, pem: carol.ed.pem },
        { id: carol.rsa.keyId, pem: carol.rsa.pem },
        { id: keyUrl, pem },
      ],
    };
  },
  // Pleroma (lib/pleroma/web/activity_pub/views/user_view.ex, Utils.make_json_ld_header): ActivityStreams, then the
  // instance's own litepub context. It stands for Akkoma, which renders actors with the same view.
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
  const document = { ...pler.document, "@context": [AS, litepub, { "@language": "und" }] };
  web.serve(pler.uri, document);
  return { document, signers: [legacySigner(pler)], keys: [{ id: pler.keyId, pem: pler.pem }] };
}

async function setup() {
  const store = await migratedStore();
  await completeSetup(store);
  await seedLocalAccount(store, "kopje.test", { id: "111111111111111111", username: "alice", key: LEGACY_EMPTY_KEK });
  const web = new RemoteWeb();
  const h = harness(store, {}, BUILD, { keygen: fixtureKeyGen, loader: web.loader });
  return { store, web, send: async (init: RequestInit) => (await h.request("/inbox", init)).status };
}

async function algorithmOf(pem: string): Promise<string> {
  return (await importSpki(pem)).algorithm.name;
}

// What actorViewLoader handed Fedify, where the sources have it (remote-actor.ts fedifyHandOff).
const handOff = (remoteActor as Record<string, unknown>).fedifyHandOff as
  | { observe: ((path: string, url: string, answer: { document: unknown; contextUrl: string | null }) => void) | null }
  | undefined;
const project = (remoteActor as Record<string, unknown>).actorProjection as
  | ((document: unknown) => Promise<unknown>)
  | undefined;

// Each signer's Follow, cold: its verdict, the first URL asked for, the account's columns and every key stored.
async function verdicts(build: (web: RemoteWeb) => Promise<Peer>) {
  const { signers } = await build(new RemoteWeb());
  const answers: Json[] = [];
  for (const [index] of signers.entries()) {
    const t = await setup();
    const peer = await build(t.web);
    const signer = peer.signers[index]!;
    expect(await sql(t.store, "SELECT key_id FROM remote_keys")).toEqual([]);
    const handed: { url: string; document: unknown; contextUrl: string | null }[] = [];
    if (handOff !== undefined) {
      handOff.observe = (path, url, answer) => {
        if (path === "actorViewLoader") {
          handed.push({ url, document: answer.document, contextUrl: answer.contextUrl });
        }
      };
    }
    let status: number;
    try {
      status = await t.send(await signer.sign(follow(String(peer.document.id))));
    } finally {
      if (handOff !== undefined) {
        handOff.observe = null;
      }
    }
    // A key Kopje does not find in its owner's document is fetched by Fedify itself, through actorViewLoader.
    if (handOff !== undefined && signer.keyId.split("#")[0] !== peer.document.id) {
      expect(handed.length, signer.keyId).toBeGreaterThan(0);
    }
    // Each answer actorViewLoader gave Fedify is the projection of the document served at the URL asked for.
    for (const answer of handed) {
      const served = t.web.served.get(answer.url.split("#")[0]!);
      expect(served, answer.url).toBeDefined();
      expect(answer, answer.url).toEqual({
        url: answer.url,
        document: await project!(served!.body),
        contextUrl: null,
      });
    }
    const [account] = await sql<{ display_name: string; note: string; inbox_url: string | null }>(
      t.store,
      "SELECT display_name, note, inbox_url FROM accounts WHERE uri = ?",
      String(peer.document.id),
    );
    const keys = await sql<{ key_id: string; pem: string }>(
      t.store,
      "SELECT key_id, pem FROM remote_keys ORDER BY key_id",
    );
    answers.push({
      keyId: signer.keyId,
      status,
      asked: t.web.fetched[0],
      account: account ?? null,
      keys: await Promise.all(keys.map(async (key) => ({ ...key, algorithm: await algorithmOf(key.pem) }))),
      follows: (await sql(t.store, "SELECT 1 AS x FROM follows")).length,
    });
  }
  return answers;
}

// What a peer's cold Follow by `keyId` must give.
async function expected(peer: Peer, keyId: string) {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    keyId,
    status: 202,
    asked: keyId.split("#")[0],
    account: {
      display_name: storedDisplayName(text(peer.document.name)),
      note: sanitizeRemoteBio(storedText(text(peer.document.summary))),
      inbox_url: peer.document.inbox,
    },
    keys: await Promise.all(
      peer.keys
        .toSorted((a, b) => (a.id < b.id ? -1 : 1))
        .map(async (key) => ({ key_id: key.id, pem: key.pem, algorithm: await algorithmOf(key.pem) })),
    ),
    follows: 1,
  };
}

describe("real senders' actor and key forms, verified cold (ID-1, RES-2)", () => {
  it.each(Object.keys(PEERS))("verifies %s's signatures by each key it signs with", async (name) => {
    const answers = await verdicts(PEERS[name]!);
    const peer = await PEERS[name]!(new RemoteWeb());
    expect(answers).toHaveLength(peer.signers.length);
    for (const answer of answers) {
      expect(answer, String(answer.keyId)).toEqual(await expected(peer, String(answer.keyId)));
    }
  });

  // Mastodon reads no context it names (FetchRemoteActorService reads JSON): an actor whose litepub context does not
  // load is read as one whose context does.
  it("verifies Pleroma's signature when its litepub context does not load", async () => {
    const answers = await verdicts((web) => pleroma(web, false));
    const peer = await pleroma(new RemoteWeb(), false);
    expect(answers).toEqual([await expected(peer, "https://pleroma.example/users/pler#main-key")]);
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

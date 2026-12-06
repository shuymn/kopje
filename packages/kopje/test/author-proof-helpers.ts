import { exportSpki, signJsonLd, signObject } from "@fedify/fedify";
import { CryptographicKey, Delete, Multikey, Person, PUBLIC_COLLECTION, Tombstone } from "@fedify/vocab";
import jsonld from "jsonld/dist/jsonld.esm.js";

import { RSA_ALGORITHM } from "../src/security/key-wrap";
import { NOW } from "./app-helpers";
import { MASTODON, mastodonActor, type RemoteWeb, serveOwnHandle, type TestActor } from "./inbox-helpers";
import { AS, PUBLIC } from "./inbox-status-helpers";
import { contexts } from "./quote-helpers";

// Signed Deletes as Mastodon 4.4 to 4.7 send them (federation/author-proof.ts PROFILES).

type Json = Record<string, unknown>;

const SECURITY = "https://w3id.org/security/v1";
const IDENTITY = "https://w3id.org/identity/v1";

export function mastodonDelete(actor: TestActor, uri: string, id = `${uri}#delete`): Json {
  return {
    "@context": [AS, { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" }, SECURITY],
    id,
    type: "Delete",
    actor: actor.uri,
    to: [PUBLIC],
    object: { id: uri, type: "Tombstone", atomUri: uri },
  };
}

export function mastodonStampDelete(actor: TestActor, stamp: { uri: string; quoting: string; quoted: string }): Json {
  return {
    "@context": [
      AS,
      {
        gts: "https://gotosocial.org/ns#",
        QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
        interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
        interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
      },
      SECURITY,
    ],
    id: `${stamp.uri}#delete`,
    type: "Delete",
    actor: actor.uri,
    to: [PUBLIC],
    object: {
      id: stamp.uri,
      type: "QuoteAuthorization",
      attributedTo: actor.uri,
      interactingObject: stamp.quoting,
      interactionTarget: stamp.quoted,
    },
  };
}

// Mastodon 4.7.5's Delete of a feature authorization (ActivityPub::DeleteFeatureAuthorizationSerializer, its object
// the FeatureAuthorizationSerializer's): the member revoking its membership of `collection`.
export function mastodonFeatureDelete(member: TestActor, authorization: string, collection: string): Json {
  return {
    "@context": [
      AS,
      {
        gts: "https://gotosocial.org/ns#",
        FeatureAuthorization: "https://w3id.org/fep/7aa9#FeatureAuthorization",
        interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
        interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
      },
      SECURITY,
    ],
    id: `${authorization}#delete`,
    type: "Delete",
    actor: member.uri,
    to: [PUBLIC],
    object: {
      id: authorization,
      type: "FeatureAuthorization",
      interactingObject: collection,
      interactionTarget: member.uri,
    },
  };
}

// The RsaSignature2017 LinkedDataSignature#sign! writes up to 4.6 (type, creator, created, signatureValue: no @context
// of its own, which Fedify's signJsonLd adds and its verification ignores), by `signer`'s key.
export async function mastodonSigned(json: Json, signer: TestActor): Promise<Json> {
  const signed = (await signJsonLd(json, signer.privateKey, new URL(signer.keyId), {
    contextLoader: contexts,
  })) as Json;
  const { "@context": _context, ...signature } = signed.signature as Json;
  return { ...signed, signature };
}

export function signTime(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(0, 19)}Z`;
}

// The RsaSignature2017 that LinkedDataSignature#sign! writes from Mastodon 4.7.0 (v4.7.3
// linked_data_signature.rb:39-58), by `signer`'s key.
export async function mastodon47Signed(
  json: Json,
  signer: TestActor,
  options: { created?: string; expires?: string | number; unsafe?: true } = {},
): Promise<Json> {
  const { signature: _signature, ...body } = json;
  const created = options.created ?? signTime(NOW);
  const expires = options.expires ?? signTime(NOW + 2 * 24 * 60 * 60 * 1000);
  const hash = async (document: unknown) => {
    const canonical = await jsonld.canonize(document, {
      algorithm: "RDFC-1.0",
      format: "application/n-quads",
      documentLoader: contexts,
      // unsafe: canonicalized as Mastodon before 4.7.7 signs, dropping a statement it cannot express (an undefined
      // key's blank-node predicate) where safe mode refuses the body.
      ...(options.unsafe === true ? { safe: false } : {}),
    });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const message =
    (await hash({ creator: signer.keyId, created, expires, "@context": "https://w3id.org/identity/v1" })) +
    (await hash(body));
  const value = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer.privateKey, new TextEncoder().encode(message));
  const signatureValue = btoa(String.fromCharCode(...new Uint8Array(value)));
  return { ...body, signature: { type: "RsaSignature2017", creator: signer.keyId, created, expires, signatureValue } };
}

// A Mastodon 4.7 Person (ActivityPub::ActorSerializer of v4.7.5), its key one created on 4.7.
export async function mastodon47Actor(
  web: RemoteWeb,
  username: string,
  options: { key?: number; origin?: string } = {},
): Promise<TestActor> {
  const actor = await mastodonActor(web, username, options);
  const keyId = `${actor.uri}#rsa-0123456789abcdef`;
  const document: Json = {
    ...actor.document,
    "@context": [
      AS,
      SECURITY,
      "https://purl.archive.org/socialweb/webfinger",
      {
        manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
        toot: "http://joinmastodon.org/ns#",
        featured: { "@id": "toot:featured", "@type": "@id" },
        featuredTags: { "@id": "toot:featuredTags", "@type": "@id" },
        alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
        movedTo: { "@id": "as:movedTo", "@type": "@id" },
        schema: "http://schema.org#",
        PropertyValue: "schema:PropertyValue",
        value: "schema:value",
        discoverable: "toot:discoverable",
        suspended: "toot:suspended",
        memorial: "toot:memorial",
        indexable: "toot:indexable",
        attributionDomains: { "@id": "toot:attributionDomains", "@container": "@set" },
        showFeatured: "toot:showFeatured",
        showMedia: "toot:showMedia",
        showRepliesInMedia: "toot:showRepliesInMedia",
        gts: "https://gotosocial.org/ns#",
        interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
        canFeature: { "@id": "https://w3id.org/fep/7aa9#canFeature", "@type": "@id" },
        canQuote: { "@id": "gts:canQuote", "@type": "@id" },
        automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
        manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
        focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
      },
    ],
    webfinger: `${username}@${new URL(actor.uri).host}`,
    showFeatured: true,
    showMedia: true,
    showRepliesInMedia: true,
    publicKey: { id: keyId, owner: actor.uri, publicKeyPem: actor.pem },
  };
  web.serve(actor.uri, document);
  return { ...actor, keyId, document };
}

// The @context of a Delete Mastodon 4.5.21 forwarded, as received: its full_context (app/helpers/context_helper.rb).
export const MASTODON_45_FORWARDED_CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    movedTo: { "@id": "as:movedTo", "@type": "@id" },
    alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
    toot: "http://joinmastodon.org/ns#",
    Emoji: "toot:Emoji",
    featured: { "@id": "toot:featured", "@type": "@id" },
    featuredTags: { "@id": "toot:featuredTags", "@type": "@id" },
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    ostatus: "http://ostatus.org#",
    atomUri: "ostatus:atomUri",
    inReplyToAtomUri: "ostatus:inReplyToAtomUri",
    conversation: "ostatus:conversation",
    focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
    blurhash: "toot:blurhash",
    discoverable: "toot:discoverable",
    indexable: "toot:indexable",
    memorial: "toot:memorial",
    votersCount: "toot:votersCount",
    suspended: "toot:suspended",
    attributionDomains: { "@id": "toot:attributionDomains", "@container": "@set" },
    QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest",
    quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
    quoteUri: "http://fedibird.com/ns#quoteUri",
    _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
    quoteAuthorization: { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
    gts: "https://gotosocial.org/ns#",
    interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
    canQuote: { "@id": "gts:canQuote", "@type": "@id" },
    automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
    manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
    QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
    interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
    interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
  },
];

// full_context's extension object at every tag v4.6.0 to v4.7.5, in Ruby's merge order. Regenerate with
// `SRC="$(git -C <mastodon> show v4.7.5:app/helpers/context_helper.rb)" ruby -rjson -e 'eval(ENV["SRC"]);
// o=Object.new; o.extend(ContextHelper); puts JSON.pretty_generate(o.full_context)'`.
const MASTODON_46_EXTENSIONS = {
  manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
  sensitive: "as:sensitive",
  Hashtag: "as:Hashtag",
  movedTo: { "@id": "as:movedTo", "@type": "@id" },
  alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
  toot: "http://joinmastodon.org/ns#",
  Emoji: "toot:Emoji",
  featured: { "@id": "toot:featured", "@type": "@id" },
  featuredTags: { "@id": "toot:featuredTags", "@type": "@id" },
  schema: "http://schema.org#",
  PropertyValue: "schema:PropertyValue",
  value: "schema:value",
  ostatus: "http://ostatus.org#",
  atomUri: "ostatus:atomUri",
  inReplyToAtomUri: "ostatus:inReplyToAtomUri",
  conversation: "ostatus:conversation",
  focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
  blurhash: "toot:blurhash",
  discoverable: "toot:discoverable",
  indexable: "toot:indexable",
  memorial: "toot:memorial",
  votersCount: "toot:votersCount",
  suspended: "toot:suspended",
  attributionDomains: { "@id": "toot:attributionDomains", "@container": "@set" },
  showFeatured: "toot:showFeatured",
  showMedia: "toot:showMedia",
  showRepliesInMedia: "toot:showRepliesInMedia",
  QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest",
  quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
  quoteUri: "http://fedibird.com/ns#quoteUri",
  _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
  quoteAuthorization: { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
  gts: "https://gotosocial.org/ns#",
  interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
  canFeature: { "@id": "https://w3id.org/fep/7aa9#canFeature", "@type": "@id" },
  canQuote: { "@id": "gts:canQuote", "@type": "@id" },
  automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
  manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
  QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
  interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
  interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
  FeatureRequest: "https://w3id.org/fep/7aa9#FeatureRequest",
  FeaturedCollection: "https://w3id.org/fep/7aa9#FeaturedCollection",
  FeaturedItem: "https://w3id.org/fep/7aa9#FeaturedItem",
  FeatureAuthorization: "https://w3id.org/fep/7aa9#FeatureAuthorization",
  topic: { "@id": "https://w3id.org/fep/7aa9#topic", "@type": "@id" },
  featuredObject: { "@id": "https://w3id.org/fep/7aa9#featuredObject", "@type": "@id" },
  featureAuthorization: { "@id": "https://w3id.org/fep/7aa9#featureAuthorization", "@type": "@id" },
};

// The @context of a Delete Mastodon 4.6.11 forwards (ActivityPub::ProcessCollectionService), and of one Mastodon 4.7.5
// forwards (ActivityPub::ProcessActivityService): full_context at those tags.
export const MASTODON_46_FORWARDED_CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  "https://purl.archive.org/socialweb/webfinger",
  MASTODON_46_EXTENSIONS,
];
export const MASTODON_47_FORWARDED_CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  "https://www.w3.org/ns/cid/v1",
  "https://purl.archive.org/socialweb/webfinger",
  MASTODON_46_EXTENSIONS,
];

// full_context's extension object at v4.6.12, v4.6.13, v4.7.6, v4.7.7 and v5.0.0: 4.6.0's with featuredCollections
// appended (actor_featured_collections, mastodon#41728).
const MASTODON_4612_EXTENSIONS = {
  ...MASTODON_46_EXTENSIONS,
  featuredCollections: { "@id": "https://w3id.org/fep/7aa9#featuredCollections", "@type": "@id" },
};

// The @context of a Delete Mastodon 4.6.13 forwards, and of one Mastodon 4.7.7 forwards: full_context at those tags
// (and at v5.0.0, the 4.7.7 one).
export const MASTODON_4613_FORWARDED_CONTEXT = [
  ...MASTODON_46_FORWARDED_CONTEXT.slice(0, -1),
  MASTODON_4612_EXTENSIONS,
];
export const MASTODON_477_FORWARDED_CONTEXT = [...MASTODON_47_FORWARDED_CONTEXT.slice(0, -1), MASTODON_4612_EXTENSIONS];

// The @context a Mastodon of each release line forwards under (full_context at v4.5.21, v4.6.11, v4.6.13, v4.7.5 and
// v4.7.7).
export const MASTODON_FORWARDED_CONTEXTS = [
  ["4.5.21", MASTODON_45_FORWARDED_CONTEXT],
  ["4.6.11", MASTODON_46_FORWARDED_CONTEXT],
  ["4.6.13", MASTODON_4613_FORWARDED_CONTEXT],
  ["4.7.5", MASTODON_47_FORWARDED_CONTEXT],
  ["4.7.7", MASTODON_477_FORWARDED_CONTEXT],
] as const;

// `context` (a forwarded one, MASTODON_47_FORWARDED_CONTEXT by default) with `term` left out of its inline object.
export function forwardedContextWithout(term: string, context: readonly unknown[] = MASTODON_47_FORWARDED_CONTEXT) {
  const { [term]: _left, ...inline } = context.at(-1) as Json;
  return [...context.slice(0, -1), inline];
}

// What a Mastodon holding a boost or quote forwards of a signed Delete: compacted under full_context, then
// patch_for_forwarding! restores every value but the @context; the signature is kept. Checked with jsonld.js, not
// Mastodon's Ruby.
export function mastodonForwarded(signed: Json, context: unknown = MASTODON_45_FORWARDED_CONTEXT): Json {
  return { ...signed, "@context": context };
}

// What Mastodon 5.0 forwards of a signed Delete from a server other than its author's (ProcessActivityService at
// v5.0.0, :42-62, mastodon#41856): compacted under full_context with no patch_for_forwarding!, so a one-element `to` is
// its item and Public is as:Public.
export async function mastodon50Reforwarded(received: Json): Promise<Json> {
  const { signature, ...body } = received;
  const compacted = await jsonld.compact(body, MASTODON_477_FORWARDED_CONTEXT, { documentLoader: contexts });
  return { ...(compacted as Json), "@context": MASTODON_477_FORWARDED_CONTEXT, signature };
}

// What Mastodon 4.7 forwards of a signed reply or shared-status edit it did not author: compacted under full_context
// (which drops nulls), then patch_for_forwarding!; the signature is kept. Checked with jsonld.js, not Mastodon's Ruby.
export function mastodonForwardedActivity(signed: Json, context: unknown = MASTODON_47_FORWARDED_CONTEXT): Json {
  const compacted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(compacted)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, v]) => v !== null)
              .map(([k, v]) => [k, compacted(v)]),
          )
        : value;
  const { signature, ...body } = signed;
  return { ...(compacted(body) as Json), "@context": context, signature };
}

// An actor of `origin` with an RSA key (HTTP signatures) and an Ed25519 Multikey (FEP-8b32 proofs), served on `web`;
// `sign` makes an eddsa-jcs-2022 proof (vc-di-eddsa §3.3).
export async function fepActor(web: RemoteWeb, username: string, options: { origin?: string } = {}) {
  const rsa = (await crypto.subtle.generateKey(
    { ...RSA_ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const ed = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const uri = `${options.origin ?? MASTODON}/users/${username}`;
  const keyId = `${uri}#ed25519-key`;
  const person = new Person({
    id: new URL(uri),
    preferredUsername: username,
    inbox: new URL(`${uri}/inbox`),
    publicKey: new CryptographicKey({ id: new URL(`${uri}#main-key`), owner: new URL(uri), publicKey: rsa.publicKey }),
    assertionMethods: [new Multikey({ id: new URL(keyId), controller: new URL(uri), publicKey: ed.publicKey })],
  });
  const document = (await person.toJsonLd({ format: "compact", contextLoader: contexts })) as Json;
  web.serve(uri, document);
  serveOwnHandle(web, document);
  const actor: TestActor = {
    uri,
    keyId: `${uri}#main-key`,
    privateKey: rsa.privateKey,
    pem: await exportSpki(rsa.publicKey),
    document,
  };
  const fedify = async (id: string, object: string): Promise<Json> => {
    const unsigned = new Delete({ id: new URL(id), actor: new URL(uri), object: new URL(object) });
    const signed = await signObject(unsigned, ed.privateKey, new URL(keyId), {
      contextLoader: contexts,
      documentLoader: contexts,
    });
    return (await signed.toJsonLd({ format: "compact", contextLoader: contexts })) as Json;
  };
  const sign = (body: Json, options: ProofOptions = {}) =>
    dataIntegrityProof(body, { privateKey: ed.privateKey, keyId }, options);
  const both = (id: string, object: string, options: { before246?: boolean } = {}) =>
    fedifyDualSigned({ actor: uri, id, object, ed: { privateKey: ed.privateKey, keyId }, rsa: actor, ...options });
  return { actor, fedify, sign, both };
}

// The Delete Fedify's sendActivity writes for a sender with Ed25519 and RSA keys (fixtures/ld-signed/fedify.mjs): an
// eddsa-jcs-2022 proof, then an RsaSignature2017 by signJsonLd. `before246`: as Fedify 2.4.5 writes it.
async function fedifyDualSigned(options: {
  actor: string;
  id: string;
  object: string;
  ed: { privateKey: CryptoKey; keyId: string };
  rsa: { privateKey: CryptoKey; keyId: string };
  before246?: boolean;
}): Promise<Json> {
  const { actor, id, object, ed, rsa } = options;
  const unsigned = new Delete({
    id: new URL(id),
    actor: new URL(actor),
    to: PUBLIC_COLLECTION,
    object: new Tombstone({ id: new URL(object) }),
  });
  const compact = (await unsigned.toJsonLd({ format: "compact", contextLoader: contexts })) as Json;
  const context = compact["@context"] as unknown[];
  const body = {
    ...compact,
    "@context": options.before246 === true ? [IDENTITY, AS, ...context.slice(2)] : context,
    to: PUBLIC,
  };
  const proven = await dataIntegrityProof(body, ed, { created: new Date(NOW).toISOString() });
  const signed = await signJsonLd(proven, rsa.privateKey, new URL(rsa.keyId), { contextLoader: contexts });
  return options.before246 === true ? { ...signed, signature: { ...signed.signature, "@context": IDENTITY } } : signed;
}

type ProofOptions = { proofContext?: unknown; omitContext?: boolean; extra?: Json; created?: string };

// `body` with an eddsa-jcs-2022 proof by `ed`, made as Fedify's createProof makes one (its options hashed under the
// body's @context unless `proofContext`), the proof's own @context written unless `omitContext`.
async function dataIntegrityProof(
  body: Json,
  ed: { privateKey: CryptoKey; keyId: string },
  options: ProofOptions = {},
): Promise<Json> {
  const config = {
    "@context": options.proofContext ?? body["@context"],
    type: "DataIntegrityProof",
    cryptosuite: "eddsa-jcs-2022",
    verificationMethod: ed.keyId,
    proofPurpose: "assertionMethod",
    created: options.created ?? "2026-11-13T00:00:00Z",
    ...options.extra,
  };
  const digest = async (value: unknown) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value))));
  const message = new Uint8Array([...(await digest(config)), ...(await digest(body))]);
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", ed.privateKey, message));
  const { "@context": context, ...rest } = config;
  const proof = { ...(options.omitContext === true ? {} : { "@context": context }), ...rest };
  return { ...body, proof: { ...proof, proofValue: `z${base58btc(signature)}` } };
}

// JCS (RFC 8785) of JSON made of strings, arrays, objects, booleans and null: members sorted by their UTF-16 names.
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58btc(bytes: Uint8Array): string {
  let n = 0n;
  for (const byte of bytes) {
    n = n * 256n + BigInt(byte);
  }
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) {
      break;
    }
    out = `1${out}`;
  }
  return out;
}

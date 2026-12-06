import { detachSignature, type DocumentLoader, preloadedContexts, verifyJsonLd, verifyObject } from "@fedify/fedify";
import { Delete } from "@fedify/vocab";

import { SIGNATURE_VALUE_MAX } from "../domain/activities";
import { RefusedFetchError } from "./loader";
import { MASTODON_CONTEXT_TERMS, MASTODON_NAMED_CONTEXTS } from "./mastodon-context";
import { actorProjection, handOff, preloadedContextLoader } from "./remote-actor";

// The author's own proof on a Delete (ID-1's exception): an RsaSignature2017 Linked Data Signature or an FEP-8b32
// Object Integrity Proof, which Fedify verifies. A body is considered only in one of the closed PROFILES, so its
// JSON-LD meaning is its literal JSON and what Fedify verifies is what Kopje reads: no inline term can nest, drop,
// alias or redefine a key, and no context resolves differently between verification and parsing. Any other form is
// answered as a proof that does not verify (docs/mastodon-deviations.md).
//   - A Mastodon signature's `expires` is judged at the instant the request reached the inbox (OPS-1), as Mastodon's
//     verify_actor! refuses a past one; Fedify covers it with the signature but compares it with no clock.
//   - The key must be one the actor's own document embeds, in the view Fedify parses for its HTTP signature's key, so a
//     key elsewhere, a did:key or another actor's key is never found.
//   - Contexts come from Fedify's preloaded set alone: never fetched, never from the request's loaders or their cache.
//   - RES-2: signatureValue and proofValue are bounded before the actor's document is read or Fedify decodes either.
//   - A body Fedify signs with both (fedifyBoth*) is proven by its proof alone, verified without `signature`, which
//     the proof does not cover (FEP-8b32; Mastodon 5.0 process_activity_service.rb:54-59,66-72,114); the signature is
//     matched to Fedify's shape and never verified, and a relay forwards the body without it.

type Json = Record<string, unknown>;

export type ProvenDelete = { id: string; actor: string; object: string };

const AS = "https://www.w3.org/ns/activitystreams";
const SECURITY = "https://w3id.org/security/v1";
const IDENTITY = "https://w3id.org/identity/v1";

type Profile = {
  // FEDIFY_SIGNATURE_CONTEXTS is Fedify's createSignature's own @context.
  form: "mastodon" | "fedify" | "proof";
  // "forwarded": as Mastodon compacts a body it forwards.
  context: readonly unknown[] | "forwarded";
  // Besides @context, id, type, actor, object and its proof.
  extra: readonly string[];
  // An IRI string, or an embedded object with exactly these keys, its `type` this one, every value a string.
  object: readonly ObjectForm[];
  // Never verified.
  signature?: "fedify";
};

type ObjectForm = "iri" | { type: string; keys: readonly string[] };

const TOMBSTONE = { type: "Tombstone", keys: ["id", "type", "atomUri"] } as const;
const QUOTE_AUTHORIZATION = {
  type: "QuoteAuthorization",
  keys: ["id", "type", "attributedTo", "interactingObject", "interactionTarget"],
} as const;

const FEATURE_AUTHORIZATION = {
  type: "FeatureAuthorization",
  keys: ["id", "type", "interactingObject", "interactionTarget"],
} as const;

// Fedify 2.4.5 and 2.4.6.
const FEDIFY_TOMBSTONE = { type: "Tombstone", keys: ["id", "type"] } as const;

// The same in Fedify 2.4.5 and 2.4.6.
const FEDIFY_DELETE_CONTEXT = [
  "https://w3id.org/security/data-integrity/v1",
  "https://gotosocial.org/ns",
  {
    toot: "http://joinmastodon.org/ns#",
    misskey: "https://misskey-hub.net/ns#",
    fedibird: "http://fedibird.com/ns#",
    sensitive: "as:sensitive",
    votersCount: { "@id": "toot:votersCount", "@type": "http://www.w3.org/2001/XMLSchema#nonNegativeInteger" },
    Emoji: "toot:Emoji",
    Hashtag: "as:Hashtag",
    ChatMessage: "http://litepub.social/ns#ChatMessage",
    quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
    quoteUrl: "as:quoteUrl",
    _misskey_quote: "misskey:_misskey_quote",
    quoteUri: "fedibird:quoteUri",
    QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
    QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest",
    quoteAuthorization: { "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" },
  },
] as const;

// security/v1 from @fedify/fedify 2.4.6, identity/v1 before it (a sender on either still current). Fedify's verifier
// hashes the options under identity/v1 whatever it is.
const FEDIFY_SIGNATURE_CONTEXTS: readonly unknown[] = [SECURITY, IDENTITY];

// Each its sender's @context verbatim and the keys its serializer writes.
export const PROFILES: Readonly<Record<string, Profile>> = {
  // ActivityPub::DeleteSerializer (DeleteNoteSerializer from 4.6) signed by LinkedDataSignature#sign!, which appends
  // security/v1; the same from 4.4 to 4.7.
  mastodonStatus: {
    form: "mastodon",
    context: [AS, { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" }, SECURITY],
    extra: ["to"],
    object: [TOMBSTONE],
  },
  // ActivityPub::DeleteQuoteAuthorizationSerializer as 4.5.10 and later write it (RevokeQuoteService).
  mastodonStamp: {
    form: "mastodon",
    context: [
      AS,
      {
        gts: "https://gotosocial.org/ns#",
        QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
        interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
        interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
      },
      SECURITY,
    ],
    extra: ["to"],
    object: [QUOTE_AUTHORIZATION],
  },
  // Mastodon 4.7.5's ActivityPub::DeleteFeatureAuthorizationSerializer (RevokeCollectionItemService), relayed by the
  // collection's owner to the collection's reach.
  mastodonFeature: {
    form: "mastodon",
    context: [
      AS,
      {
        gts: "https://gotosocial.org/ns#",
        FeatureAuthorization: "https://w3id.org/fep/7aa9#FeatureAuthorization",
        interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
        interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
      },
      SECURITY,
    ],
    extra: ["to"],
    object: [FEATURE_AUTHORIZATION],
  },
  // federation/ld-sign.ts.
  kopjeStatus: {
    form: "fedify",
    context: [
      AS,
      { sensitive: "as:sensitive", Hashtag: "as:Hashtag", ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" },
      SECURITY,
    ],
    extra: ["to"],
    object: [TOMBSTONE],
  },
  // federation/ld-sign.ts.
  kopjeStamp: { form: "fedify", context: [AS, SECURITY], extra: ["to"], object: ["iri"] },
  // As a Mastodon 4.4 to 5.0 forwards them: the compaction under full_context with the signature kept as received;
  // patch_for_forwarding! restores Public and single-item arrays but not the @context, so only the @context changes.
  // A forwarder before 4.5.10 drops the signature of Mastodon's stamp Delete (safe_for_forwarding?). 5.0 forwards
  // another server's Delete without patch_for_forwarding!, so `to` may be the single value as:Public.
  mastodonForwardedStatus: { form: "mastodon", context: "forwarded", extra: ["to"], object: [TOMBSTONE] },
  kopjeForwardedStatus: { form: "fedify", context: "forwarded", extra: ["to"], object: [TOMBSTONE] },
  mastodonForwardedStamp: { form: "mastodon", context: "forwarded", extra: ["to"], object: [QUOTE_AUTHORIZATION] },
  kopjeForwardedStamp: { form: "fedify", context: "forwarded", extra: ["to"], object: ["iri"] },
  // Fedify's signObject under its default Delete context, which it copies into the proof (security/v1 leading from
  // 2.4.6, identity/v1 before); without `signature`, also what a Mastodon 5.0 forwards from a relay.
  fedifyProof: fedifyProfile([AS, SECURITY, ...FEDIFY_DELETE_CONTEXT]),
  fedifyProofBefore246: fedifyProfile([IDENTITY, AS, ...FEDIFY_DELETE_CONTEXT]),
  // Fedify's sendActivity for a sender with both an Ed25519 and an RSA key: the proof, then an RsaSignature2017 over
  // the body and the proof (process_activity_service.rb:73-74 for 5.0's forward).
  fedifyBoth: { ...fedifyProfile([AS, SECURITY, ...FEDIFY_DELETE_CONTEXT]), signature: "fedify" },
  fedifyBothBefore246: { ...fedifyProfile([IDENTITY, AS, ...FEDIFY_DELETE_CONTEXT]), signature: "fedify" },
};

function fedifyProfile(context: readonly unknown[]): Profile {
  return { form: "proof", context, extra: ["to", "cc"], object: ["iri", FEDIFY_TOMBSTONE] };
}

const SIGNATURE_KEYS = ["type", "creator", "created", "signatureValue"];
// LinkedDataSignature#sign! (Time#iso8601 of a UTC time).
const SIGN_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// Fedify 2.4.5's createProof. `expires` (object_integrity_proof.rb:19) is outside the profile: no sender writes it, and
// Fedify would judge it at its own clock, not at the time the request reached the inbox (OPS-1).
const PROOF_KEYS = ["type", "cryptosuite", "verificationMethod", "proofPurpose", "proofValue", "created"];

// eddsa-jcs-2022: `z`, then the base58btc of 64 bytes, at most 88 digits (58^87 < 2^512 <= 58^88). Fedify decodes any
// multibase prefix; a longer encoding of the same bytes, which no sender writes, is refused.
export const PROOF_VALUE_MAX = 1 + 88;

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isJson(a) && isJson(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return a === b;
}

function hasKeys(value: Json, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return (
    required.every((k) => Object.hasOwn(value, k)) && keys.every((k) => required.includes(k) || optional.includes(k))
  );
}

function isAddress(value: unknown): boolean {
  return typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string"));
}

function everyString(value: Json): boolean {
  return Object.values(value).every((v) => typeof v === "string");
}

function isForwardedContext(context: unknown): boolean {
  if (!Array.isArray(context)) {
    return false;
  }
  const object: unknown = context.at(-1);
  return (
    MASTODON_NAMED_CONTEXTS.some(
      (named) => context.length === named.length + 1 && named.every((url, i) => context[i] === url),
    ) &&
    isJson(object) &&
    Object.entries(object).every(
      ([term, definition]) =>
        Object.hasOwn(MASTODON_CONTEXT_TERMS, term) &&
        MASTODON_CONTEXT_TERMS[term]!.some((allowed) => deepEqual(allowed, definition)),
    )
  );
}

const NAMED_TERMS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...new Set(MASTODON_NAMED_CONTEXTS.flat())].map((url) => {
    const context: unknown = (preloadedContexts[url] as Json | undefined)?.["@context"];
    const objects = (Array.isArray(context) ? context : [context]).filter(isJson);
    return [url, new Set(objects.flatMap((object) => Object.keys(object).filter((term) => !term.startsWith("@"))))];
  }),
);

// ActivityStreams' `@vocab` is `_:`, so an undefined key is a blank-node predicate, which Mastodon 4.7.7 refuses when
// it canonicalizes a relayed body (JsonLdHelper#canonicalize, safe: true) and Fedify's verifier drops from the hash.
function definesEveryKey(json: Json): boolean {
  const context = json["@context"] as unknown[];
  const inline: unknown = context.at(-1);
  const defines = (key: string) =>
    (isJson(inline) && Object.hasOwn(inline, key)) ||
    context.some((entry) => typeof entry === "string" && NAMED_TERMS.get(entry)?.has(key) === true);
  return [json, json.object]
    .filter(isJson)
    .every((node) => Object.keys(node).every((key) => key.startsWith("@") || defines(key)));
}

function profileOf(json: Json): { profile: Profile; object: string; embedded: boolean } | null {
  for (const profile of Object.values(PROFILES)) {
    const context = json["@context"];
    if (profile.context === "forwarded" ? !isForwardedContext(context) : !deepEqual(context, profile.context)) {
      continue;
    }
    const proofs = profile.form !== "proof" ? ["signature"] : profile.signature ? ["proof", "signature"] : ["proof"];
    const base = ["@context", "id", "type", "actor", "object", ...proofs];
    if (
      !hasKeys(json, base, profile.extra) ||
      json.type !== "Delete" ||
      typeof json.id !== "string" ||
      typeof json.actor !== "string" ||
      !profile.extra.every((k) => json[k] === undefined || isAddress(json[k]))
    ) {
      continue;
    }
    const object = objectId(json.object, profile.object);
    if (
      object === null ||
      !(profile.form === "proof"
        ? isProof(json) && (profile.signature === undefined || isSignature(json.signature, profile.signature))
        : isSignature(json.signature, profile.form))
    ) {
      continue;
    }
    return { profile, object, embedded: typeof json.object !== "string" };
  }
  return null;
}

function objectId(value: unknown, forms: readonly ObjectForm[]): string | null {
  for (const form of forms) {
    if (form === "iri") {
      if (typeof value === "string") {
        return value;
      }
    } else if (isJson(value) && hasKeys(value, form.keys) && everyString(value) && value.type === form.type) {
      return value.id as string;
    }
  }
  return null;
}

// SIGNATURE_VALUE_MAX is the padded Base64 of an RSA-16384 signature: the runtime imports no larger RSA key, so no key
// Fedify verifies with makes a longer valid one. Mastodon writes `expires` from 4.7.0.
function isSignature(value: unknown, form: "mastodon" | "fedify"): boolean {
  if (!isJson(value)) {
    return false;
  }
  const required = form === "fedify" ? [...SIGNATURE_KEYS, "@context"] : SIGNATURE_KEYS;
  return (
    hasKeys(value, required, form === "mastodon" ? ["expires"] : []) &&
    everyString(value) &&
    value.type === "RsaSignature2017" &&
    (value.signatureValue as string).length <= SIGNATURE_VALUE_MAX &&
    (form === "mastodon"
      ? value.expires === undefined || (typeof value.expires === "string" && isSignTime(value.expires))
      : FEDIFY_SIGNATURE_CONTEXTS.includes(value["@context"]))
  );
}

// No 30 February.
function isSignTime(value: string): boolean {
  const time = Date.parse(value);
  return (
    SIGN_TIME.test(value) && Number.isFinite(time) && new Date(time).toISOString() === `${value.slice(0, -1)}.000Z`
  );
}

// A second proof is refused: no sender writes one, so how Fedify judges several is not relied on. mldsa44-jcs-2024,
// which Mastodon 4.7 verifies (object_integrity_proof.rb:7), is refused: no sender writes it and Fedify 2.4.5's
// verifier lacks it.
function isProof(json: Json): boolean {
  const proofs = Array.isArray(json.proof) ? json.proof : [json.proof];
  return (
    proofs.length === 1 &&
    proofs.every((proof) => {
      if (!isJson(proof) || !hasKeys(proof, PROOF_KEYS, ["@context"])) {
        return false;
      }
      const { "@context": context, ...rest } = proof;
      return (
        everyString(rest) &&
        rest.type === "DataIntegrityProof" &&
        rest.cryptosuite === "eddsa-jcs-2022" &&
        (rest.proofValue as string).length <= PROOF_VALUE_MAX &&
        (context === undefined || deepEqual(context, json["@context"]))
      );
    })
  );
}

function withoutFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

function keyIdsOf(json: Json, profile: Profile): string[] {
  if (profile.form !== "proof") {
    return [(json.signature as Json).creator as string];
  }
  return (Array.isArray(json.proof) ? json.proof : [json.proof]).map(
    (proof) => (proof as Json).verificationMethod as string,
  );
}

// Equal is not earlier, as Mastodon's `past?`.
function expired(json: Json, receivedAt: number): boolean {
  const expires = isJson(json.signature) ? json.signature.expires : undefined;
  return typeof expires === "string" && Date.parse(expires) < receivedAt;
}

// The same node described twice, which Mastodon 4.7.7 does not prove for a relay (LinkedDataSignature#verify_actor!,
// ambiguous_jsonld_structure?, json_ld_helper.rb:161-177); FEP-8b32 proofs and IRI objects are not checked, as there.
export function describesItsIdTwice(json: Json): boolean {
  const matched = profileOf(json);
  return matched !== null && matched.profile.form !== "proof" && matched.embedded && matched.object === json.id;
}

// Checked after profile matching, as in Mastodon 4.7.7, before the author's document is fetched.
export function leavesKeyUndefined(json: Json): boolean {
  const matched = profileOf(json);
  return matched !== null && matched.profile.context === "forwarded" && !definesEveryKey(json);
}

// A fedifyBoth* body loses `signature`, which the verified proof does not cover and the relaying server could have
// altered, as Mastodon 5.0 forwards it (process_activity_service.rb:54-59,66-72).
export function relayedOnward(json: Json): Json {
  const matched = profileOf(json);
  return matched?.profile.form === "proof" && matched.profile.signature !== undefined
    ? (detachSignature(json) as Json)
    : json;
}

export function hasAuthorProof(json: Json): boolean {
  return (json.signature !== undefined && json.signature !== null) || (json.proof !== undefined && json.proof !== null);
}

// A caller other than Fedify's defaults is a test that counts the calls.
export type ProofVerifiers = { verifyObject: typeof verifyObject; verifyJsonLd: typeof verifyJsonLd };

// receivedAt: when the request reached the inbox, its spool time on replay.
export async function verifyAuthorProof(
  json: Json,
  expected: ProvenDelete,
  actorDocument: unknown,
  receivedAt: number,
  verifiers: ProofVerifiers = { verifyObject, verifyJsonLd },
): Promise<boolean> {
  const matched = profileOf(json);
  if (
    matched === null ||
    (matched.profile.context === "forwarded" && !definesEveryKey(json)) ||
    json.id !== expected.id ||
    json.actor !== expected.actor ||
    matched.object !== expected.object ||
    !keyIdsOf(json, matched.profile).every((id) => withoutFragment(id) === expected.actor) ||
    expired(json, receivedAt)
  ) {
    return false;
  }
  // Made here so that no caller hands Fedify another form.
  const view = await actorProjection(actorDocument);
  const documentLoader: DocumentLoader = (url) =>
    withoutFragment(url) === expected.actor
      ? Promise.resolve(handOff("authorProof", url, { document: view, documentUrl: expected.actor, contextUrl: null }))
      : Promise.reject(new RefusedFetchError(new URL(url), "Not the actor document"));
  const options = { documentLoader, contextLoader: preloadedContextLoader };
  try {
    let proven: unknown;
    if (matched.profile.form !== "proof") {
      proven = (await verifiers.verifyJsonLd(json, options)) ? await Delete.fromJsonLd(json, options) : null;
    } else {
      proven = await verifiers.verifyObject(Delete, detachSignature(json), options);
    }
    return (
      proven instanceof Delete &&
      proven.id?.href === expected.id &&
      proven.actorIds.length === 1 &&
      proven.actorIds[0]?.href === expected.actor &&
      proven.objectIds.length === 1 &&
      proven.objectIds[0]?.href === expected.object
    );
  } catch {
    return false;
  }
}

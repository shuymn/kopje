import { type DocumentLoader, preloadedContexts, verifyJsonLd, verifyObject } from "@fedify/fedify";
import { Delete } from "@fedify/vocab";

import { SIGNATURE_VALUE_MAX } from "../domain/activities";
import { RefusedFetchError } from "./loader";
import { MASTODON_CONTEXT_TERMS, MASTODON_NAMED_CONTEXTS } from "./mastodon-context";
import { actorProjection, handOff, preloadedContextLoader } from "./remote-actor";

// The author's own proof on a Delete (ID-1's exception, domain/inbox.ts relayedDelete, and the forward of an author's
// own Delete, recordForwards): a Linked Data Signature (RsaSignature2017, as Mastodon signs a status's or a stamp's
// Delete with always_sign) or an FEP-8b32 Object Integrity Proof, which Fedify verifies. A body is considered only in
// one of the closed forms below (PROFILES), taken from its sender's source: its @context deep-equal to the profile's
// (or, as Mastodon forwards it, one release line's MASTODON_NAMED_CONTEXTS and an object of MASTODON_CONTEXT_TERMS
// alone), every URL in it preloaded, and every key at every level one the sender writes; after the profile matches, a
// forwarded body whose @context leaves one of its keys undefined is not proven (leavesKeyUndefined). In that form the
// body's JSON-LD meaning is its literal JSON, so what Fedify verifies is what Kopje reads: no inline term can nest,
// drop, alias or redefine a key (`@nest`, `null`, `proof`, `type`), and no context resolves differently between
// verification and parsing. Any other form, a relayed Delete from Misskey or from a
// Mastodon release with another context included, is answered as a proof that does not verify
// (docs/mastodon-deviations.md): relayed, dropped with 202 (inbound.ts relayed, proof-invalid); the author's own Delete
// applies as unproven and forwards nothing (inbound.ts proveDelete).
//   - A Mastodon signature's `expires` (LinkedDataSignature#sign! writes it from 4.7.0) is judged at the instant the
//     request reached the inbox (OPS-1): one earlier does not prove, as Mastodon's verify_actor! refuses a past one.
//     Fedify covers it with the signature but compares it with no clock.
//   - The key must be one the actor's own document embeds: the verifiers load keys through a loader that serves only
//     that document (fetched and checked as any actor's, inbound.ts), in the view Fedify parses for its HTTP
//     signature's key (remote-actor.ts actorProjection), so a key elsewhere, a did:key or a key of another actor is
//     never found. Fedify then requires the key's owner (or controller) to be the activity's actor.
//   - Contexts come from Fedify's preloaded set alone, for the verification and every parse: never fetched, never from
//     the request's loaders or their cache.
//   - The proven Delete has exactly the literal id, one actor (the author) and one object, the literal object's id.
//   - A signature's signatureValue is at most SIGNATURE_VALUE_MAX UTF-16 code units and a proof's proofValue at most
//     PROOF_VALUE_MAX (RES-2), the longest a valid one can be: checked with the profile, before the actor's document is
//     read and before Fedify decodes either value.
//   - A body Fedify signs with both (fedifyBoth*: the proof first, then the LD signature over the body and the proof) is
//     proven by its proof alone, verified over the body without `signature`, which the proof does not cover (FEP-8b32;
//     Mastodon 5.0 process_activity_service.rb:114); the signature is only matched to Fedify's shape and never
//     verified, as Mastodon 5.0 accepts a valid proof whatever the LD signature holds (:54-59,66-72). Relayed, it is
//     forwarded without that signature (relayedOnward). Before any verifier runs, such a body costs what any body here
//     does: matching the profiles, each linear in the body (within INBOX_BODY_LIMIT, RES-1), and one shallow copy
//     without `signature` (its top-level keys, at most the profile's eight); then one verifyObject, no verifyJsonLd and
//     no load but the actor's document.

type Json = Record<string, unknown>;

export type ProvenDelete = { id: string; actor: string; object: string };

const AS = "https://www.w3.org/ns/activitystreams";
const SECURITY = "https://w3id.org/security/v1";
const IDENTITY = "https://w3id.org/identity/v1";

type Profile = {
  // The proof: an RsaSignature2017 signature as Mastodon's LinkedDataSignature#sign! writes it, or as Fedify's
  // createSignature does (with its own @context, FEDIFY_SIGNATURE_CONTEXTS), or FEP-8b32 proofs.
  form: "mastodon" | "fedify" | "proof";
  // The sender's @context, or "forwarded": as Mastodon compacts a body it forwards (isForwardedContext).
  context: readonly unknown[] | "forwarded";
  // The top-level keys the sender may write besides @context, id, type, actor, object and its proof.
  extra: readonly string[];
  // The forms the object may take: an IRI string, or an embedded object with exactly these keys, its `type` this one,
  // every value a string.
  object: readonly ObjectForm[];
  // For a proof profile, an LD signature the body also carries, in Fedify's shape (isSignature), never verified.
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

// The Tombstone @fedify/vocab writes for a Delete of a status (Fedify 2.4.5 and 2.4.6).
const FEDIFY_TOMBSTONE = { type: "Tombstone", keys: ["id", "type"] } as const;

// The tail of the default context @fedify/vocab gives a Delete, the same in 2.4.5 and 2.4.6.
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

// The signature's own @context Fedify's createSignature writes: security/v1 from @fedify/fedify 2.4.6, identity/v1
// before it (a sender on either still current). Fedify's verifier hashes the options under identity/v1 whatever it is.
const FEDIFY_SIGNATURE_CONTEXTS: readonly unknown[] = [SECURITY, IDENTITY];

// The accepted forms, each its sender's @context verbatim and the keys its serializer writes.
export const PROFILES: Readonly<Record<string, Profile>> = {
  // Mastodon's status Delete: ActivityPub::DeleteSerializer (DeleteNoteSerializer from 4.6, the same body; its
  // TombstoneSerializer's context_extensions :atom_uri, app/helpers/context_helper.rb atom_uri), signed by
  // LinkedDataSignature#sign!, which appends security/v1. The bodies are the same from 4.4 to 4.7.
  mastodonStatus: {
    form: "mastodon",
    context: [AS, { ostatus: "http://ostatus.org#", atomUri: "ostatus:atomUri" }, SECURITY],
    extra: ["to"],
    object: [TOMBSTONE],
  },
  // Mastodon's stamp Delete: ActivityPub::DeleteQuoteAuthorizationSerializer, its object the
  // QuoteAuthorizationSerializer's as 4.5.10 and later write it (context_helper.rb quote_authorizations), signed as
  // above (RevokeQuoteService).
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
  // Mastodon 4.7.5's feature authorization Delete: ActivityPub::DeleteFeatureAuthorizationSerializer, its object the
  // FeatureAuthorizationSerializer's (context_helper.rb feature_authorizations), signed as above
  // (RevokeCollectionItemService), and relayed by the collection's owner to the collection's reach (#1589).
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
  // Kopje's status Delete (domain/activities.ts deleteSigning, SIGNED_DELETE_CONTEXT; federation/ld-sign.ts).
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
  // Kopje's stamp Delete (domain/activities.ts stampDeleteActivity; federation/ld-sign.ts).
  kopjeStamp: { form: "fedify", context: [AS, SECURITY], extra: ["to"], object: ["iri"] },
  // Mastodon's and Kopje's status and stamp Delete, as a Mastodon (4.4 to 5.0) forwards them: a status's when it holds
  // a boost or quote of the status, a stamp's when it holds a quote naming the stamp (Activity::Delete#revoke_quote,
  // with no forwardable? check, through the local sharers of the quoting status). ActivityPub::ProcessCollectionService
  // (ProcessActivityService from 4.7) replaces the body with its compaction under full_context (JsonLdHelper#compact,
  // the signature kept as received), patch_for_forwarding! puts back the values compaction changed (Public,
  // single-item arrays) but not the @context, and ActivityPub::Forwarder sends that copy. Its @context is one of the
  // three MASTODON_NAMED_CONTEXTS sequences, then the extension object. The keys of these senders' bodies are all
  // full_context terms (Mastodon's stamp's from 4.5.10, which added its terms), so only the @context changes. A
  // forwarder before 4.5.10 drops the signature of Mastodon's stamp Delete (safe_for_forwarding?): a relay without a
  // proof. 5.0 forwards a Delete its author sent it as received (in its author's own profile), and one it received
  // from another server as the compaction alone, with no patch_for_forwarding! (mastodon#41856): `to` the single value
  // as:Public, which `extra` admits as a string.
  mastodonForwardedStatus: { form: "mastodon", context: "forwarded", extra: ["to"], object: [TOMBSTONE] },
  kopjeForwardedStatus: { form: "fedify", context: "forwarded", extra: ["to"], object: [TOMBSTONE] },
  mastodonForwardedStamp: { form: "mastodon", context: "forwarded", extra: ["to"], object: [QUOTE_AUTHORIZATION] },
  kopjeForwardedStamp: { form: "fedify", context: "forwarded", extra: ["to"], object: ["iri"] },
  // A Delete Fedify signs with an FEP-8b32 proof (signObject) under its default Delete context (@fedify/vocab
  // Delete#toJsonLd docContext), which copies that context into the proof: from 2.4.6 ActivityStreams and security/v1
  // lead it, before 2.4.6 identity/v1 and ActivityStreams, a sender on either still current. Its object an IRI, or the
  // Tombstone Fedify embeds; without `signature`, also the body a Mastodon 5.0 forwards from a relay it received
  // (process_activity_service.rb:54-59,66-72).
  fedifyProof: fedifyProfile([AS, SECURITY, ...FEDIFY_DELETE_CONTEXT]),
  fedifyProofBefore246: fedifyProfile([IDENTITY, AS, ...FEDIFY_DELETE_CONTEXT]),
  // The same, as Fedify's sendActivity writes it when its sender has both an Ed25519 and an RSA key: the proof, then an
  // RsaSignature2017 over the body and the proof (middleware sendActivity, signJsonLd after signOutgoingActivity),
  // received from its author or as a Mastodon 5.0 forwards an author's own Delete (process_activity_service.rb:73-74).
  fedifyBoth: { ...fedifyProfile([AS, SECURITY, ...FEDIFY_DELETE_CONTEXT]), signature: "fedify" },
  fedifyBothBefore246: { ...fedifyProfile([IDENTITY, AS, ...FEDIFY_DELETE_CONTEXT]), signature: "fedify" },
};

function fedifyProfile(context: readonly unknown[]): Profile {
  return { form: "proof", context, extra: ["to", "cc"], object: ["iri", FEDIFY_TOMBSTONE] };
}

const SIGNATURE_KEYS = ["type", "creator", "created", "signatureValue"];
// The form of `created` and `expires` in LinkedDataSignature#sign! (Time#iso8601 of a UTC time).
const SIGN_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// The keys Fedify 2.4.5's createProof writes, and nothing else. `expires`, which Mastodon 4.7 accepts at receipt
// (object_integrity_proof.rb:19), is outside the profile: no sender of one writes it, and Fedify would judge it at its
// own clock, not at the time the request reached the inbox (OPS-1).
const PROOF_KEYS = ["type", "cryptosuite", "verificationMethod", "proofPurpose", "proofValue", "created"];

// The longest proofValue, in UTF-16 code units, of an eddsa-jcs-2022 proof: the multibase prefix `z` the suite writes,
// then the base58btc of an Ed25519 signature's 64 bytes, at most 88 digits (58^87 < 2^512 <= 58^88; a leading zero
// byte is one digit `1`, and the 63 bytes after it take at most 87). Fedify decodes a value under any multibase
// prefix; a longer encoding of the same 64 bytes, which no sender writes, is refused.
export const PROOF_VALUE_MAX = 1 + 88;

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON equality, member order aside.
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

// Whether `value` has every key of `required`, and no key outside `required` and `optional`.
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

// The @context of a body Mastodon forwards: one of MASTODON_NAMED_CONTEXTS exactly, in order, then one object, each of
// whose terms is one MASTODON_CONTEXT_TERMS lists, with a definition a release gave it.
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

// The terms each of MASTODON_NAMED_CONTEXTS defines, from its preloaded document (keywords aside).
const NAMED_TERMS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [...new Set(MASTODON_NAMED_CONTEXTS.flat())].map((url) => {
    const context: unknown = (preloadedContexts[url] as Json | undefined)?.["@context"];
    const objects = (Array.isArray(context) ? context : [context]).filter(isJson);
    return [url, new Set(objects.flatMap((object) => Object.keys(object).filter((term) => !term.startsWith("@"))))];
  }),
);

// Whether a forwarded body's @context (isForwardedContext) defines every key of the body and of its embedded object:
// its inline object or one of its named contexts. ActivityStreams' `@vocab` is `_:`, so a key left undefined is a
// blank-node predicate, which Mastodon 4.7.7 refuses when it canonicalizes a relayed body (JsonLdHelper#canonicalize,
// safe: true) and Fedify's verifier drops from the graph it hashes.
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

// The profile `json` is in exactly, its literal object id, and whether that object is embedded; null when it is in none.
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

// Fedify's createSignature names one of FEDIFY_SIGNATURE_CONTEXTS as the signature's own @context and writes no
// `expires`; Mastodon writes no @context, and `expires` from 4.7.0 (in sign!'s form, a valid instant). Either's
// signatureValue is within SIGNATURE_VALUE_MAX, the padded Base64 of an RSA-16384 signature: an RSA signature is as
// long as its key's modulus, and the runtime imports no RSA key over 16,384 bits, so no key Fedify verifies with makes
// a longer valid one.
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

// Whether `value` is a time as sign! writes it, naming a valid instant (no 30 February).
function isSignTime(value: string): boolean {
  const time = Date.parse(value);
  return (
    SIGN_TIME.test(value) && Number.isFinite(time) && new Date(time).toISOString() === `${value.slice(0, -1)}.000Z`
  );
}

// One proof (alone, or alone in an array, as Fedify's signObject writes one), a DataIntegrityProof (eddsa-jcs-2022)
// whose proofValue is within PROOF_VALUE_MAX and whose own @context, when it has one, is the body's. A second proof is
// refused, whatever it is: no sender of a profile writes one, so how Fedify judges several (2.4.5 refuses the body when
// any of them fails) is not relied on. An mldsa44-jcs-2024 proof, which Mastodon 4.7 verifies
// (object_integrity_proof.rb:7), is in no profile: no sender of one writes the suite, and Fedify 2.4.5's verifier does
// not include it, though the runtime could verify ML-DSA-44 (workerd's node:crypto); it is refused here, before any
// verifier runs.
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

// The key ids that prove a body in `profile` (its signature's creator, or for a proof profile every proof's
// verificationMethod, whatever signature it also carries): strings there.
function keyIdsOf(json: Json, profile: Profile): string[] {
  if (profile.form !== "proof") {
    return [(json.signature as Json).creator as string];
  }
  return (Array.isArray(json.proof) ? json.proof : [json.proof]).map(
    (proof) => (proof as Json).verificationMethod as string,
  );
}

// `json` without its `signature` member: what an FEP-8b32 proof covers.
function withoutSignature(json: Json): Json {
  const { signature: _signature, ...rest } = json;
  return rest;
}

// Whether a Mastodon signature's `expires` (its form checked by isSignature) is earlier than `receivedAt`; equal is
// not, as Mastodon's `past?`.
function expired(json: Json, receivedAt: number): boolean {
  const expires = isJson(json.signature) ? json.signature.expires : undefined;
  return typeof expires === "string" && Date.parse(expires) < receivedAt;
}

// Whether `json`, in an LD-signed profile with an embedded object, gives that object the Delete's own id: the same node
// described twice, which Mastodon 4.7.7 does not prove when it proves a relay (LinkedDataSignature#verify_actor!,
// linked_data_signature.rb:14, ambiguous_jsonld_structure?, json_ld_helper.rb:161-177). An FEP-8b32 proof and an
// object given as an IRI are not checked, as there (ObjectIntegrityProof#verify_actor! calls no such check).
export function describesItsIdTwice(json: Json): boolean {
  const matched = profileOf(json);
  return matched !== null && matched.profile.form !== "proof" && matched.embedded && matched.object === json.id;
}

// Whether `json`, in a forwarded profile, leaves one of its keys undefined (definesEveryKey): a proof check after
// profile matching, as in Mastodon 4.7.7, which inbound.ts (relayed, proveDelete) runs before fetching the author's
// document, so a body of both this shape and describesItsIdTwice's is refused by either check.
export function leavesKeyUndefined(json: Json): boolean {
  const matched = profileOf(json);
  return matched !== null && matched.profile.context === "forwarded" && !definesEveryKey(json);
}

// The body a proven relayed Delete is forwarded as (domain/inbox.ts recordForwards): in a proof profile that also
// carries an LD signature (fedifyBoth*), the body without `signature`, which the verified proof does not cover and the
// relaying server could have altered, as Mastodon 5.0 forwards a relay whose proof alone verifies
// (process_activity_service.rb:54-59,66-72); any other, as received.
export function relayedOnward(json: Json): Json {
  const matched = profileOf(json);
  return matched?.profile.form === "proof" && matched.profile.signature !== undefined ? withoutSignature(json) : json;
}

// Whether the body carries an author proof at all (an LD signature or an FEP-8b32 proof), valid or not.
export function hasAuthorProof(json: Json): boolean {
  return (json.signature !== undefined && json.signature !== null) || (json.proof !== undefined && json.proof !== null);
}

// Fedify's verifiers of an LD signature and of an FEP-8b32 proof; a caller other than Fedify's defaults is a test that
// counts the calls.
export type ProofVerifiers = { verifyObject: typeof verifyObject; verifyJsonLd: typeof verifyJsonLd };

// Whether `json` is, in one of the PROFILES, a Delete of exactly `expected` proven by a key the actor's document
// embeds, at `receivedAt` (epoch milliseconds: when the request reached the inbox, its spool time on replay).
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
  // The actor's document as Fedify reads it for the HTTP signature's key (remote-actor.ts actorProjection), made here
  // so that no caller hands Fedify another form.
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
      proven = await verifiers.verifyObject(Delete, withoutSignature(json), options);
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

// Mastodon's full_context (context_helper.rb), read from each release tag's source, v4.4.0 to v4.7.7 and v5.0.0.
// Mastodon 4.4 to 4.7 compacts a signed activity under full_context before it forwards it (JsonLdHelper#compact), so
// a forwarded Delete carries one release line's named contexts and then one such object. Mastodon 5.0 forwards as
// received, or as that compaction without patch_for_forwarding! (process_activity_service.rb:42-75 at v5.0.0).

const AS = "https://www.w3.org/ns/activitystreams";
const SECURITY = "https://w3id.org/security/v1";
const CID = "https://www.w3.org/ns/cid/v1";
const WEBFINGER = "https://purl.archive.org/socialweb/webfinger";

// Every URL is one of Fedify's preloaded contexts. cid/v1's scoped contexts apply only under `service` or to a node
// typed Multikey or JsonWebKey, which no profile body can carry.
export const MASTODON_NAMED_CONTEXTS: readonly (readonly string[])[] = [
  [AS, SECURITY],
  [AS, SECURITY, WEBFINGER],
  [AS, SECURITY, CID, WEBFINGER],
];

// Every definition any release above gave each term; the last is 4.7.7's, the release whose reading of an LD-signed
// body federation/ld-signed-body.ts models.
export const MASTODON_CONTEXT_TERMS: Readonly<Record<string, readonly unknown[]>> = {
  manuallyApprovesFollowers: ["as:manuallyApprovesFollowers"],
  sensitive: ["as:sensitive"],
  Hashtag: ["as:Hashtag"],
  movedTo: [{ "@id": "as:movedTo", "@type": "@id" }],
  alsoKnownAs: [{ "@id": "as:alsoKnownAs", "@type": "@id" }],
  toot: ["http://joinmastodon.org/ns#"],
  Emoji: ["toot:Emoji"],
  featured: [{ "@id": "toot:featured", "@type": "@id" }],
  featuredTags: [{ "@id": "toot:featuredTags", "@type": "@id" }],
  schema: ["http://schema.org#"],
  PropertyValue: ["schema:PropertyValue"],
  value: ["schema:value"],
  ostatus: ["http://ostatus.org#"],
  atomUri: ["ostatus:atomUri"],
  inReplyToAtomUri: ["ostatus:inReplyToAtomUri"],
  conversation: ["ostatus:conversation"],
  focalPoint: [{ "@container": "@list", "@id": "toot:focalPoint" }],
  blurhash: ["toot:blurhash"],
  discoverable: ["toot:discoverable"],
  indexable: ["toot:indexable"],
  memorial: ["toot:memorial"],
  votersCount: ["toot:votersCount"],
  suspended: ["toot:suspended"],
  attributionDomains: [
    { "@id": "toot:attributionDomains", "@type": "@id" },
    { "@id": "toot:attributionDomains", "@container": "@set" },
  ],
  showFeatured: ["toot:showFeatured"],
  showMedia: ["toot:showMedia"],
  showRepliesInMedia: ["toot:showRepliesInMedia"],
  QuoteRequest: ["https://w3id.org/fep/044f#QuoteRequest"],
  gts: ["https://gotosocial.org/ns#"],
  interactionPolicy: [{ "@id": "gts:interactionPolicy", "@type": "@id" }],
  canFeature: [{ "@id": "https://w3id.org/fep/7aa9#canFeature", "@type": "@id" }],
  canQuote: [{ "@id": "gts:canQuote", "@type": "@id" }],
  automaticApproval: [{ "@id": "gts:automaticApproval", "@type": "@id" }],
  manualApproval: [{ "@id": "gts:manualApproval", "@type": "@id" }],
  quote: ["https://w3id.org/fep/044f#quote", { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" }],
  quoteUri: ["http://fedibird.com/ns#quoteUri"],
  _misskey_quote: ["https://misskey-hub.net/ns#_misskey_quote"],
  quoteAuthorization: [{ "@id": "https://w3id.org/fep/044f#quoteAuthorization", "@type": "@id" }],
  interactingObject: [{ "@id": "gts:interactingObject" }, { "@id": "gts:interactingObject", "@type": "@id" }],
  interactionTarget: [{ "@id": "gts:interactionTarget" }, { "@id": "gts:interactionTarget", "@type": "@id" }],
  QuoteAuthorization: ["https://w3id.org/fep/044f#QuoteAuthorization"],
  FeatureRequest: ["https://w3id.org/fep/7aa9#FeatureRequest"],
  FeaturedCollection: ["https://w3id.org/fep/7aa9#FeaturedCollection"],
  FeaturedItem: ["https://w3id.org/fep/7aa9#FeaturedItem"],
  FeatureAuthorization: ["https://w3id.org/fep/7aa9#FeatureAuthorization"],
  topic: [{ "@id": "https://w3id.org/fep/7aa9#topic", "@type": "@id" }],
  featuredObject: [{ "@id": "https://w3id.org/fep/7aa9#featuredObject", "@type": "@id" }],
  featureAuthorization: [{ "@id": "https://w3id.org/fep/7aa9#featureAuthorization", "@type": "@id" }],
  featuredCollections: [{ "@id": "https://w3id.org/fep/7aa9#featuredCollections", "@type": "@id" }],
};

// The olm extension of Mastodon 3.5.0 to 4.2.29 (removed in 4.3.0), which the actor serializer always names, so every
// LD-signed Update(Person) of those releases defines it inline. Not part of full_context; only rule (5) of
// federation/ld-signed-body.ts admits it.
export const MASTODON_OLM_TERMS: Readonly<Record<string, readonly unknown[]>> = {
  toot: ["http://joinmastodon.org/ns#"],
  Device: ["toot:Device"],
  Ed25519Signature: ["toot:Ed25519Signature"],
  Ed25519Key: ["toot:Ed25519Key"],
  Curve25519Key: ["toot:Curve25519Key"],
  EncryptedMessage: ["toot:EncryptedMessage"],
  publicKeyBase64: ["toot:publicKeyBase64"],
  deviceId: ["toot:deviceId"],
  claim: [{ "@type": "@id", "@id": "toot:claim" }],
  fingerprintKey: [{ "@type": "@id", "@id": "toot:fingerprintKey" }],
  identityKey: [{ "@type": "@id", "@id": "toot:identityKey" }],
  devices: [{ "@type": "@id", "@id": "toot:devices" }],
  messageFranking: ["toot:messageFranking"],
  messageType: ["toot:messageType"],
  cipherText: ["toot:cipherText"],
};

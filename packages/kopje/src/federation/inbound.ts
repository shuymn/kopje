import {
  type DocumentLoader,
  exportSpki,
  FetchError,
  importSpki,
  type KeyCache,
  verifyRequestDetailed,
  type VerifyRequestDetailedResult,
  type VerifyRequestOptions,
} from "@fedify/fedify";
import { CryptographicKey } from "@fedify/vocab";
import { decodeDict, Item } from "structured-field-values";
import { Temporal } from "temporal-polyfill";

import {
  type ActivityRef,
  designatedSigner,
  type InboundActivity,
  type InboxGate,
  keyFresh,
  type Prefetched,
  type ReceiveAnswer,
  type StoredRemoteKey,
} from "../domain/inbox";
import type { ActorState, RemoteActorInput, RemoteProfileInput } from "../domain/remote-actors";
import type { FeaturedCollectionInput } from "../domain/remote-featured-collections";
import { flagObjects, MAX_FLAG_OBJECTS, reportComment } from "../domain/reports";
import { fetchableHref, sameOrigin } from "../platform/http-url";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { jsonRefusal, jsonTextMalformed } from "../platform/json-bounds";
import { isActivityPubMediaType, parseMediaType } from "../platform/media-type";
import { railsBlank } from "../platform/rails-blank";
import { callStore } from "../platform/store-client";
import { type GoneSettled, goneSettler, type SettleGone } from "./actor-gone";
import {
  describesItsIdTwice,
  hasAuthorProof,
  leavesKeyUndefined,
  relayedOnward,
  verifyAuthorProof,
} from "./author-proof";
import { COLLECTIONS_CAPS } from "./collections";
import { featuredCollectionOf, featuredItemOf } from "./featured-collections";
import {
  afterRevisionRead,
  createRemoteLoaders,
  type FederationDeps,
  type FederationState,
  type RemoteLoaders,
  withinBounds,
} from "./federation";
import { signatureKeyId } from "./inbox-request";
import { isObject, typeIs } from "./json-shapes";
import { ldSignedReading, type Rules, type TypeReader } from "./ld-signed-body";
import {
  createContextLoader,
  createSafeLoader,
  isTransientLoadError,
  type LoaderDeps,
  loadFailureOf,
  RefusedFetchError,
  type FetchBudget,
  requestBudget,
  requireObjectRoot,
} from "./loader";
import {
  actorViewLoader,
  type FetchedActor,
  fetchActor,
  loadActor,
  MAX_PUBLIC_KEYS,
  ownKeys,
  preloadedContextLoader,
  readEmbeddedActor,
} from "./remote-actor";
import {
  ACTOR_TYPES,
  CONVERTED_TYPES,
  fetchRemoteStatus,
  idOf,
  parseRemoteStatus,
  STATUS_TYPES,
  statusIdentity,
} from "./remote-status";
import { confirmedInput } from "./resolve";

// Inbound activities: verification, identity and each activity's shape in the Worker, the effects in one Store
// operation (domain/inbox.ts). The same path serves a live POST and the replay of a spooled one. Effects are idempotent
// by natural keys and retractions (ID-7); a refused activity reserves and records nothing.
//   1. An ActivityStreams Content-Type (ID-8).
//   2. The HTTP signature verifies at the time the request was received (OPS-1) and covers what Mastodon 4.7 requires;
//      else 401, nothing changes (ID-1).
//   3. The body's envelope (ID-8). A FeatureRequest alone may name no actor (Mastodon 4.7.5 sends it so): its actor is
//      then the signature's key id without its fragment, which step 4 requires to be the key's owner.
//   4. ID-1: the actor is remote and owns the verifying key; a relayed Delete applies as the actor's only with the
//      actor's own proof (author-proof.ts), and any other relay is dropped with 202.
//   5. Per type, what the Store cannot fetch itself (ID-1, ID-4).
//   6. The Store applies it, asking for documents it needs first (at most MAX_STORE_ROUNDS rounds, NET-4); the first
//      round that stores the actor's document issues a new revision, so no later round stores it again (ID-1).

export type InboundRequest = {
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array;
  // The spool time on replay.
  receivedAt: number;
};

// 202 is done or deliberately ignored, as Mastodon answers; 503 a remote fetch failed in a way that may pass.
// dropped: a 202 that applies nothing although its signer is established, logged, as Mastodon drops such a relay after
// answering 202.
export type InboxOutcome = {
  status: 202 | 401 | 415 | 503;
  reason: string;
  jobsPending?: boolean;
  delivers?: boolean;
  dropped?: true;
};

export type InboundDeps = Omit<FederationDeps, "domain"> & { domain: string; recipient: string | null };

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";
// Fedify's default for the Date header, also applied to (created), which it would otherwise allow one minute.
const TIME_WINDOW = { hours: 1 };

type Json = Record<string, unknown>;

// Mastodon's dereference_object!.
type Dereference = { type: "Dereference"; kind: "Create" | "UpdateStatus"; id: string; object: string; activity: Json };

// ID-6, ID-1: an embedded actor document is read in the Worker and stored without its keys and inboxes; the Store is
// handed the activity without it. keepsCollections: an LD-signed embedded actor whose featuredCollections the reading
// renamed is stored keeping the collections URL the Store has (keepingCollections).
type ActorUpdate = { type: "UpdateActor"; id: string; embedded: Json | null; keepsCollections?: true };

type ParsedActivity = Exclude<InboundActivity, { type: "UpdateActor" }> | Dereference | ActorUpdate;

export type Parsed =
  | { ok: true; actor: string; activity: ParsedActivity; target: string | null; body: Json; signer?: true }
  | { ok: false; reason: string; deleteOfSelf?: boolean; actor?: string };

// The states of the actor and of a Move's target are read before their documents are fetched (the revisions their
// stores compare, and the handles their claims are compared with).
export type InboundGate = {
  headers: Headers;
  parsed: Parsed;
  domainBlocked: boolean;
  key: InboxGate["key"];
  prefetch: InboxGate["prefetch"];
  states: InboxGate["states"];
};

// Only a hint for the gate's fetch preparation: a wrong one costs an unused preparation or one more Store call.
export function fetchesFirst(parsed: Parsed): string | null {
  if (!parsed.ok) {
    return null;
  }
  const { activity, actor, target } = parsed;
  const url =
    activity.type === "UpdateActor" && activity.embedded === null
      ? actor
      : activity.type === "Dereference" && sameOrigin(activity.object, actor)
        ? activity.object
        : activity.type === "Move" && target !== null && target !== actor
          ? target
          : null;
  return url === null ? null : fetchableHref(url);
}

// The activity, its boosted original, and that original's author (or the refetch of a stale stored one).
const MAX_STORE_ROUNDS = 3;

// Misskey's reactions (isLike, core/activitypub/type.ts). The emoji is not kept, as Mastodon.
export const LIKE_TYPES: ReadonlySet<string> = new Set(["Like", "EmojiReact", "EmojiReaction"]);

// A type that is no single string is no type, and marked unread (ActivityRef.typeUnread), which only undo reads.
function refOf(value: unknown, readType: TypeReader): ActivityRef {
  if (!isObject(value)) {
    return { id: idOf(value), type: null, actor: null, object: null, atomUri: null };
  }
  const type = typeof value.type === "string" ? readType(value.type) : null;
  return {
    id: idOf(value),
    type: type !== null && LIKE_TYPES.has(type) ? "Like" : type,
    ...(value.type === undefined || value.type === null || type !== null ? {} : { typeUnread: true as const }),
    actor: idOf(value.actor),
    object: idOf(value.object),
    atomUri: statusIdentity(value.atomUri),
  };
}

function originOf(uri: string | null): string | null {
  if (uri === null) {
    return null;
  }
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function hasActivityStreamsContext(context: unknown): boolean {
  // Not a substring match.
  return context === AS_CONTEXT || (Array.isArray(context) && context.some((c) => c === AS_CONTEXT));
}

// Mastodon compacts only an LD-signed one.
const AS_GIVEN: TypeReader = (type) => type;

// The envelope every activity must have before anything reads it. An LD-signed one is read only in the vocabulary
// Mastodon reads it in, its names read only where the compaction writes them so (ID-1, ldSignedReading); the activity
// as received is still what is forwarded and proven. Shared with the cutover rollback's drain, so neither hands on an
// activity the other would ignore. A FeatureRequest without an actor (Mastodon's `@json['actor'].present?`) takes
// `signer`.
async function activityEnvelope(
  json: Json,
  rules: Rules = {},
  signer: string | null = null,
): Promise<
  | {
      ok: true;
      actor: string;
      id: string | null;
      type: string;
      readType: TypeReader;
      read: Json;
      signer?: true;
      keepsCollections?: true;
    }
  | { ok: false; reason: "no-context" | "ld-context" | "incomplete" }
> {
  if (!hasActivityStreamsContext(json["@context"])) {
    return { ok: false, reason: "no-context" };
  }
  const reading = isObject(json.signature) ? await ldSignedReading(json, rules) : { readType: AS_GIVEN, body: json };
  if (reading === null) {
    return { ok: false, reason: "ld-context" };
  }
  const { readType, body: read } = reading;
  const id = typeof read.id === "string" ? read.id : null;
  const type = typeof read.type === "string" ? readType(read.type) : null;
  const named = idOf(read.actor);
  const unnamed =
    type === "FeatureRequest" &&
    (read.actor === undefined || read.actor === null || (typeof read.actor === "string" && railsBlank(read.actor)));
  const actor = unnamed ? signer : named;
  // ID-6: Mastodon 4.7.5 sends every Add and Remove without an id; a non-string one reads as none.
  if (actor === null || originOf(actor) === null || type === null || (id === null && !ID_LESS.has(type))) {
    return { ok: false, reason: "incomplete" };
  }
  const envelope = { ok: true as const, actor, id, type, readType, read };
  const kept = "undefinedCollections" in reading ? { ...envelope, keepsCollections: true as const } : envelope;
  return unnamed ? { ...kept, signer: true } : kept;
}

// Mastodon's `<actor>#main-key`.
function signerOf(keyId: string | null): string | null {
  if (keyId === null || !URL.canParse(keyId)) {
    return null;
  }
  const url = new URL(keyId);
  url.hash = "";
  return url.href;
}

// ID-6.
const ID_LESS: ReadonlySet<string> = new Set(["Add", "Remove"]);

// `rules` is for tests of the reading's second layer; every caller reads under all of them.
export async function parseActivity(body: Uint8Array, rules: Rules = {}, keyId: string | null = null): Promise<Parsed> {
  let text: string;
  let json: unknown;
  try {
    // RES-2: non-UTF-8 bytes do not parse, as Mastodon's inbox refuses them (docs/mastodon-deviations.md); the
    // signature is verified over the bytes as received.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  // RES-2: the work of reading an activity, an LD-signed body's reading included, is bounded before anything reads it.
  const refusal = jsonTextMalformed(text) ? "malformed" : jsonRefusal(json);
  if (refusal === "malformed") {
    return { ok: false, reason: "invalid-json" };
  }
  if (!isObject(json)) {
    return { ok: false, reason: "not-an-object" };
  }
  if (refusal !== null) {
    return { ok: false, reason: "too-complex" };
  }
  // Of the body as received; the activity's object is the body read's.
  const deleteOfSelf = json.type === "Delete" && idOf(json.actor) !== null && idOf(json.object) === idOf(json.actor);
  const envelope = await activityEnvelope(json, rules, signerOf(keyId));
  if (!envelope.ok) {
    return { ok: false, reason: envelope.reason, deleteOfSelf };
  }
  const { actor, id, type, readType, read } = envelope;
  const activity = keepingCollections(activityOf(type, id, actor, read, readType), envelope.keepsCollections);
  if (activity === null) {
    return { ok: false, reason: "unsupported", deleteOfSelf, actor };
  }
  const target = type === "Move" ? idOf(read.target) : null;
  return envelope.signer === true
    ? { ok: true, actor, activity, target, body: json, signer: true }
    : { ok: true, actor, activity, target, body: json };
}

// Mastodon 4.7.7 reads no collections URL from such an Update and clears the one it has, where Kopje keeps it
// (docs/mastodon-deviations.md). The renamed member is dropped, so the received URL is never stored.
function keepingCollections(
  activity: ParsedActivity | null,
  keepsCollections: true | undefined,
): ParsedActivity | null {
  if (activity?.type !== "UpdateActor" || activity.embedded === null || keepsCollections !== true) {
    return activity;
  }
  const { "_:featuredCollections": _renamed, ...embedded } = activity.embedded;
  return { ...activity, embedded, keepsCollections: true };
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).flatMap(
    (entry) => idOf(entry) ?? [],
  );
}

function statusActivity(kind: "Create" | "UpdateStatus", id: string, json: Json): ParsedActivity | null {
  if (typeof json.object === "string") {
    return { type: "Dereference", kind, id, object: json.object, activity: json };
  }
  const object = parseRemoteStatus(json.object, json);
  return object === null ? null : { type: kind, id, object };
}

// Only an embedded FeaturedCollection or FeaturedItem is read: one given by URI is never fetched. Anything else is
// read as a status, as Mastodon's Add and Remove read it.
function collectionActivity(
  type: "Add" | "Remove",
  id: string | null,
  json: Json,
  object: string | null,
): ParsedActivity | null {
  const target = idOf(json.target);
  if (target === null) {
    return null;
  }
  const embedded = isObject(json.object) ? json.object : null;
  if (embedded !== null && embedded.type === "Hashtag") {
    return typeof embedded.name === "string" ? { type, id, target, object: { hashtag: embedded.name } } : null;
  }
  if (embedded !== null && typeIs(embedded.type, ["FeaturedCollection"])) {
    const collection = featuredCollectionOf(embedded);
    return collection === null ? null : { type, id, target, object: { featuredCollection: collection } };
  }
  if (embedded !== null && typeIs(embedded.type, ["FeaturedItem"])) {
    const item = featuredItemOf(embedded);
    return item === null ? null : { type, id, target, object: { featuredItem: item } };
  }
  return object === null ? null : { type, id, target, object: { status: object } };
}

// Delete#delete_feature_authorization!.
function featureOf(value: unknown): { collection: string | null; member: string | null } | null {
  return isObject(value) && typeIs(value.type, ["FeatureAuthorization"])
    ? { collection: idOf(value.interactingObject), member: idOf(value.interactionTarget) }
    : null;
}

function activityOf(
  type: string,
  id: string | null,
  actor: string,
  json: Json,
  readType: TypeReader,
): ParsedActivity | null {
  const object = idOf(json.object);
  if (type === "Add" || type === "Remove") {
    return collectionActivity(type, id, json, object);
  }
  if (id === null) {
    return null;
  }
  if (LIKE_TYPES.has(type)) {
    return object === null ? null : { type: "Like", id, object };
  }
  switch (type) {
    // ID-7, RES-2 (docs/mastodon-deviations.md). The Store checks it again.
    case "Follow":
    case "Block":
      return object === null || !withinIdentityBound(id, ACTIVITY_ID_LIMIT) ? null : { type, id, object };
    // Accept#accept_quote!: result's first value, by id.
    case "Accept": {
      const result: unknown = Array.isArray(json.result) ? json.result[0] : json.result;
      return { type, id, object: refOf(json.object, readType), result: idOf(result) };
    }
    case "Reject":
    case "Undo":
      return { type, id, object: refOf(json.object, readType) };
    case "Move":
      // Mastodon ignores any other object.
      return object === actor ? { type, id, target: { local: "" } } : null;
    // FEP-044f: the instrument is used only as the actor's own object, with its own addressing, never the request's.
    case "QuoteRequest": {
      const instrument = idOf(json.instrument);
      return object === null || instrument === null
        ? null
        : {
            type,
            id,
            object,
            instrument,
            embedded: isObject(json.instrument) ? parseRemoteStatus(json.instrument) : null,
          };
    }
    // FEP-7aa9: an embedded instrument is not read, as Mastodon fetches it.
    case "FeatureRequest": {
      const instrument = idOf(json.instrument);
      return object === null || instrument === null ? null : { type, id, object, instrument };
    }
    case "Create":
      return statusActivity("Create", id, json);
    case "Update": {
      // ID-6.
      const embedded = isObject(json.object) ? json.object : null;
      if (object === actor) {
        return {
          type: "UpdateActor",
          id,
          embedded: embedded !== null && typeIs(embedded.type, ACTOR_TYPES) ? embedded : null,
        };
      }
      if (embedded !== null && typeIs(embedded.type, ACTOR_TYPES)) {
        return null;
      }
      // Update#update_collection, checked in the Store.
      if (embedded !== null && typeIs(embedded.type, ["FeaturedCollection"])) {
        const collection = featuredCollectionOf(embedded);
        return collection === null ? null : { type: "UpdateCollection", id, object: collection };
      }
      if (embedded !== null && !typeIs(embedded.type, [...STATUS_TYPES, ...CONVERTED_TYPES])) {
        return null;
      }
      return statusActivity("UpdateStatus", id, json);
    }
    case "Delete":
      if (object === null) {
        return null;
      }
      // Delete#delete_status reads the embedded object's atomUri too.
      return object === actor
        ? { type: "DeleteActor", id }
        : {
            type: "Delete",
            id,
            object,
            atomUri: isObject(json.object) ? statusIdentity(json.object.atomUri) : null,
            feature: featureOf(json.object),
            ...(hasAuthorProof(json) ? { signed: true } : {}),
          };
    // Mastodon's ActivityPub::Activity::Flag. The Store checks all of it again; nothing is fetched.
    case "Flag": {
      if (!withinIdentityBound(id, ACTIVITY_ID_LIMIT)) {
        return null;
      }
      const listed: unknown[] = Array.isArray(json.object) ? json.object : [json.object];
      const objects = flagObjects(listed.slice(0, MAX_FLAG_OBJECTS).flatMap((entry) => idOf(entry) ?? []));
      return objects.length === 0 ? null : { type: "Flag", id, objects, content: reportComment(json.content) };
    }
    case "Announce":
      return object === null
        ? null
        : {
            type: "Announce",
            id,
            object,
            embedded: isObject(json.object) ? parseRemoteStatus(json.object) : null,
            to: strings(json.to),
            cc: strings(json.cc),
            published: typeof json.published === "string" ? json.published : null,
            raw: JSON.stringify(json),
          };
    default:
      return null;
  }
}

type ServedKey = { key: CryptographicKey; owner: string };

type KeyLoaders = { document: DocumentLoader };

// ID-1: a key is served only while fresh (listed within 24 hours); anyAge is for the exceptions that fetch nothing. A
// key id the Store does not serve is resolved from its owner's document and not recorded in `served`, so its owner is
// judged as for any key Fedify fetches. When a key fails, Fedify refetches past this cache and reads only legacy keys,
// so verify resolves it once more.
function storedKeys(
  deps: InboundDeps,
  served: Map<string, ServedKey>,
  anyAge: boolean,
  prefetched: InboxGate["key"],
  loaders: KeyLoaders,
): KeyCache {
  return {
    async get(keyId) {
      const stored = await lookupKey(deps, keyId.href, prefetched);
      const publicKey = stored === null || (!stored.fresh && !anyAge) ? null : await importKey(stored.pem);
      if (stored === null || publicKey === null) {
        return resolvedKey(keyId, loaders);
      }
      const key = new CryptographicKey({ id: keyId, owner: new URL(stored.owner), publicKey });
      served.set(keyId.href, { key, owner: stored.owner });
      return key;
    },
    async set() {},
  };
}

// Verify's second pass, and the rollback drain, which has no Store.
function resolvingKeys(loaders: KeyLoaders): KeyCache {
  return { get: (keyId) => resolvedKey(keyId, loaders), async set() {} };
}

// ID-1: the key among the keys of the actor document at the key id without its fragment, under that very id. Anything
// else answers nothing, and Fedify fetches the key itself through the same loaders.
async function resolvedKey(keyId: URL, loaders: KeyLoaders): Promise<CryptographicKey | undefined> {
  const hash = keyId.href.indexOf("#");
  const uri = hash === -1 ? keyId.href : keyId.href.slice(0, hash);
  const loaded = await loadActor(uri, loaders.document);
  if (loaded.kind !== "ok") {
    return undefined;
  }
  const listed = (await ownKeys(loaded.actor, new URL(uri))).find((key) => key.id === keyId.href);
  const publicKey = listed === undefined ? null : await importKey(listed.pem);
  return publicKey === null ? undefined : new CryptographicKey({ id: keyId, owner: new URL(uri), publicKey });
}

async function importKey(pem: string): Promise<CryptoKey | null> {
  try {
    return await importSpki(pem);
  } catch {
    return null;
  }
}

async function lookupKey(
  deps: InboundDeps,
  keyId: string,
  prefetched: InboxGate["key"],
): Promise<StoredRemoteKey | null> {
  if (prefetched?.keyId === keyId) {
    const key = prefetched.stored;
    return key === null ? null : { owner: key.owner, pem: key.pem, fresh: keyFresh(key.fetchedAt, deps.now()) };
  }
  return callStore(() => deps.store().remoteKey(deps.build, { keyId, now: deps.now() }));
}

// A Store refusal inside a loader reaches Fedify as a failed fetch; it is maintenance, so it is rethrown.
function rethrowStoreError(state: FederationState): void {
  if (state.storeError !== null) {
    throw state.storeError;
  }
}

function isGone(result: { status: number } | { error: Error }): boolean {
  const status =
    "status" in result ? result.status : result.error instanceof FetchError ? result.error.response?.status : undefined;
  return status === 404 || status === 410;
}

function isTransientKeyFailure(result: { status: number } | { error: Error }): boolean {
  if ("status" in result) {
    return result.status === 408 || result.status === 429 || result.status >= 500;
  }
  return isTransientLoadError(result.error);
}

const NO_FETCH: DocumentLoader = (url) => Promise.reject(new RefusedFetchError(new URL(url), "Not fetched"));

// ID-1: as Mastodon 4.7 requires (SignedRequest::HttpMessageSignature#verify_signature_strength!). The digest is
// skipped for GET and HEAD, the methods for which Fedify does not compare a covered Content-Digest with the body.
const COVERED = ["@method", "@target-uri"];
const COVERED_WITH_BODY = [...COVERED, "content-digest"];

// ID-1: Fedify's verifyRequestDetailed. A required component counts only as a string item without parameters, since
// Mastodon 4.7 compares a component with its parameters serialized.
// ID-1: a draft-cavage signature verifies with an RSA key only, as Mastodon's. Fedify 2.4.5 verifies it with
// RSASSA-PKCS1-v1_5 whatever the key, and WebCrypto's verify throws InvalidAccessError for another algorithm; on that
// path it is the only WebCrypto call on a remote key, so the exception means exactly that the key cannot verify.
// ID-1, RES-2: a document Fedify loads itself is read through the projection (remote-actor.ts actorViewLoader).
async function verifyHttpSignature(
  signed: Request,
  options: VerifyRequestOptions & { documentLoader: DocumentLoader },
): Promise<VerifyRequestDetailedResult> {
  let verified: VerifyRequestDetailedResult;
  try {
    verified = await verifyRequestDetailed(signed, {
      ...options,
      documentLoader: actorViewLoader(options.documentLoader),
      contextLoader: preloadedContextLoader,
    });
  } catch (error) {
    if (
      signed.headers.has("Signature-Input") ||
      !(error instanceof DOMException && error.name === "InvalidAccessError")
    ) {
      throw error;
    }
    return { verified: false, reason: { type: "invalidSignature" } };
  }
  if (!verified.verified || !signed.headers.has("Signature-Input") || covers(signed, verified.signatureLabel)) {
    return verified;
  }
  return { verified: false, reason: { type: "invalidSignature" } };
}

function covers(signed: Request, label: string | undefined): boolean {
  if (label === undefined) {
    return false;
  }
  let members: ReturnType<typeof decodeDict>;
  try {
    members = decodeDict(signed.headers.get("Signature-Input") ?? "");
  } catch {
    return false;
  }
  if (members instanceof Map || !Object.hasOwn(members, label)) {
    return false;
  }
  const components: unknown = members[label]?.value;
  const required = signed.method === "GET" || signed.method === "HEAD" ? COVERED : COVERED_WITH_BODY;
  return (
    Array.isArray(components) &&
    required.every((name) => components.some((item: unknown) => item instanceof Item && isBare(item, name)))
  );
}

function isBare(item: Item, name: string): boolean {
  const params: unknown = item.params;
  return item.value === name && (params == null || (typeof params === "object" && Object.keys(params).length === 0));
}

type Verified = { key: CryptographicKey; pem: string } | InboxOutcome;

// When a served key fails (its actor has since replaced it under the same id), it is verified once more with every key
// resolved from the current document: Fedify's own refetch reads only legacy keys (fetchKeyDetailed).
async function verify(
  deps: InboundDeps,
  request: InboundRequest,
  headers: Headers,
  loaders: KeyLoaders,
  served: Map<string, ServedKey>,
  anyAge: boolean,
  prefetched: InboxGate["key"],
): Promise<Verified> {
  const signed = () => new Request(request.url, { method: request.method, headers, body: request.body });
  const options = {
    documentLoader: loaders.document,
    currentTime: Temporal.Instant.fromEpochMilliseconds(request.receivedAt),
    timeWindow: TIME_WINDOW,
  };
  let verified: VerifyRequestDetailedResult;
  try {
    verified = await verifyHttpSignature(signed(), {
      ...options,
      keyCache: storedKeys(deps, served, anyAge, prefetched, loaders),
    });
    if (
      !verified.verified &&
      verified.reason.type === "invalidSignature" &&
      served.size > 0 &&
      loaders.document !== NO_FETCH
    ) {
      served.clear();
      verified = await verifyHttpSignature(signed(), { ...options, keyCache: resolvingKeys(loaders) });
    }
  } catch (error) {
    const failure = loadFailureOf(error);
    if (failure === undefined) {
      throw error;
    }
    return isTransientLoadError(failure)
      ? { status: 503, reason: "key-unavailable" }
      : { status: 401, reason: "key-unusable" };
  }
  if (verified.verified) {
    const material = verified.key.publicKey;
    return material === null
      ? { status: 401, reason: "invalidSignature" }
      : { key: verified.key, pem: await exportSpki(material) };
  }
  const reason = verified.reason;
  if (reason.type !== "keyFetchError") {
    return { status: 401, reason: reason.type };
  }
  if (isTransientKeyFailure(reason.result)) {
    return { status: 503, reason: "key-unavailable" };
  }
  // Only a key that answers 404 or 410 is gone.
  return { status: 401, reason: isGone(reason.result) ? "key-gone" : "key-refused" };
}

export async function receiveInbound(
  deps: InboundDeps,
  request: InboundRequest,
  gate: InboundGate,
): Promise<InboxOutcome> {
  const { headers } = gate;
  const media = parseMediaType(headers.get("content-type") ?? "");
  if (media === null || !isActivityPubMediaType(media)) {
    return { status: 415, reason: "not-activitystreams" };
  }
  const origin = `https://${deps.domain}`;
  const state: FederationState = {
    resolvedUsername: null,
    source: null,
    storeError: null,
    ticket: gate.prefetch?.ticket ?? null,
  };
  const budget = requestBudget(Date.now());
  const loaders = createRemoteLoaders(deps, state, deps.recipient, budget, gate.prefetch?.signer);
  const { parsed, domainBlocked: blocked, key: storedKey, states } = gate;

  // The actor of the bounded envelope is judged before anything is verified, so no activity of a covered actor is
  // fetched for. An envelope with no usable actor is checked with the Store's keys alone and answered as ignored; a
  // wrong signature under a stored key stays refused (ID-1). An LD-signed body Kopje ignores is logged once.
  if (!parsed.ok) {
    if (parsed.actor === undefined) {
      const none = { document: NO_FETCH, context: NO_FETCH };
      const stored = new Map<string, ServedKey>();
      const checked = await verify(deps, request, headers, none, stored, true, storedKey);
      const missed = "status" in checked && checked.reason === "key-refused" && stored.size === 0;
      if ("status" in checked && !missed) {
        return checked;
      }
      return parsed.reason === "ld-context"
        ? { status: 202, reason: parsed.reason, dropped: true }
        : { status: 202, reason: parsed.reason };
    }
    if (blocked) {
      return { status: 202, reason: "domain-blocked" };
    }
  } else if (blocked) {
    return domainBlocked(deps, request, headers, parsed, { origin, state, budget, key: storedKey, states });
  }
  const served = new Map<string, ServedKey>();
  const settle = goneSettler(deps.store, deps.build, deps.now);
  let verified = await verify(deps, request, headers, loaders, served, false, storedKey);
  rethrowStoreError(state);
  // A stored key of any age may speak for the actor only if the actor document itself answers 404 or 410: a live actor
  // is never deleted with a key it no longer lists. Without a stored key the Delete is answered 202, as Mastodon does,
  // so that servers do not retry it. Another owner's stale key is refused here (ID-1).
  if ("status" in verified && verified.reason === "key-gone" && parsed.ok && parsed.activity.type === "DeleteActor") {
    const current = await fetchActor(parsed.actor, loaders.document, loaders.context);
    rethrowStoreError(state);
    if (current.kind === "transient") {
      return { status: 503, reason: "actor-unavailable" };
    }
    if (current.kind !== "gone") {
      return verified;
    }
    verified = await verify(deps, request, headers, { document: NO_FETCH }, served, true, storedKey);
    rethrowStoreError(state);
    if ("status" in verified) {
      return verified.reason === "key-gone" || verified.reason === "key-refused"
        ? { status: 202, reason: "unknown-actor-deleted" }
        : verified;
    }
    const recovered = verified.key.id === null ? undefined : served.get(verified.key.id.href);
    if (recovered === undefined || recovered.key !== verified.key || recovered.owner !== parsed.actor) {
      return { status: 401, reason: "not-key-owner" };
    }
  }
  // As Mastodon refetches the actor of a stored key that fails (signature_verification.rb:141); a 410 at its URI
  // deletes it under the gate's revision (ID-1) and answers 202, as the actor will not come back.
  if (
    "status" in verified &&
    verified.reason === "key-gone" &&
    parsed.actor !== undefined &&
    storedKey?.stored?.owner === parsed.actor
  ) {
    const current = await fetchActor(parsed.actor, loaders.document, loaders.context);
    rethrowStoreError(state);
    const gone = await settle(current, parsed.actor, states.actor.revision);
    if (gone.at) {
      return { status: 202, reason: "actor-gone", jobsPending: gone.jobsPending };
    }
  }
  if ("status" in verified) {
    return verified;
  }
  if (!parsed.ok) {
    return { status: 202, reason: parsed.reason };
  }
  const { actor: actorUri, activity } = parsed;

  // ID-1.
  const { key, pem } = verified;
  if (originOf(actorUri) === origin) {
    return { status: 401, reason: "local-actor" };
  }
  if (key.id === null) {
    return { status: 401, reason: "not-key-owner" };
  }
  // A key not from the Store must be listed by the owner's current document, fetched anew: the same id and material.
  const fromStore = served.get(key.id.href);
  const signerUri =
    fromStore !== undefined && fromStore.key === key ? fromStore.owner : (key.ownerId?.href ?? actorUri);
  if (parsed.signer === true && signerUri !== actorUri) {
    return { status: 401, reason: "not-key-owner" };
  }
  if (signerUri !== actorUri) {
    return relayed(deps, {
      activity,
      body: parsed.body,
      actorUri,
      signerUri,
      origin,
      key,
      pem,
      fromStore,
      loaders,
      state,
      budget,
      states,
      settle,
      receivedAt: request.receivedAt,
    });
  }
  if (activity.id !== null && !sameOrigin(activity.id, actorUri)) {
    return { status: 202, reason: "foreign-id" };
  }
  // ID-1.
  const embedded = activity.type === "UpdateActor" ? activity.embedded : null;
  let actor: RemoteActorInput | null = null;
  if (fromStore?.key !== key || (activity.type === "UpdateActor" && embedded === null)) {
    const owned = await ownerDocument(actorUri, key, pem, loaders, (fetched) =>
      settle(fetched, actorUri, states.actor.revision),
    );
    rethrowStoreError(state);
    if ("status" in owned) {
      return owned;
    }
    actor = owned.input;
  }
  // One Kopje cannot read applies nothing (202 invalid-actor), as Mastodon's ProcessAccountService drops the Update.
  let profile: RemoteProfileInput | null | undefined;
  if (embedded !== null) {
    const read = await readEmbeddedActor(actorUri, embedded, parsed.body["@context"]);
    rethrowStoreError(state);
    if (read.kind === "unusable" && actor === null) {
      return { status: 202, reason: "invalid-actor" };
    }
    if (read.kind === "unusable") {
      profile = null;
    } else {
      const checked = await confirmed(deps, loaders, read.input, states.actor);
      rethrowStoreError(state);
      if ("status" in checked) {
        return checked;
      }
      profile = profileOf(checked.input);
    }
  }
  // Neither an actor's own Delete nor an Update storing an embedded actor confirms the claim of a fetched document.
  if (actor !== null && activity.type !== "DeleteActor" && (profile === undefined || profile === null)) {
    const checked = await confirmed(deps, loaders, actor, states.actor);
    rethrowStoreError(state);
    if ("status" in checked) {
      return checked;
    }
    actor = checked.input;
  }
  return apply(deps, {
    activity: activity.type === "UpdateActor" ? { type: "UpdateActor", id: activity.id } : activity,
    target: parsed.target,
    actorUri,
    actor,
    ...(profile === undefined ? {} : { profile }),
    ...(profile !== undefined &&
    profile !== null &&
    activity.type === "UpdateActor" &&
    activity.keepsCollections === true
      ? { keepsCollections: true as const }
      : {}),
    origin,
    loaders,
    state,
    budget,
    body: parsed.body,
    states,
    settle,
    receivedAt: request.receivedAt,
  });
}

// ID-1.
function profileOf(input: RemoteActorInput): RemoteProfileInput {
  const { keys: _keys, inboxUrl: _inboxUrl, sharedInboxUrl: _sharedInboxUrl, ...profile } = input;
  return profile;
}

// R38, VIS-30: only cleanups that verify against a key the Store already holds, signed by the actor itself, with
// nothing fetched. Everything else is ignored before any fetch, as Mastodon refuses a blocked domain before verifying
// (signature_verification.rb:96-99).
const DOMAIN_BLOCKED_ADMITS: ReadonlySet<string> = new Set(["Delete", "DeleteActor", "Undo", "Reject"]);

async function domainBlocked(
  deps: InboundDeps,
  request: InboundRequest,
  headers: Headers,
  parsed: Extract<Parsed, { ok: true }>,
  context: {
    origin: string;
    state: FederationState;
    budget: FetchBudget;
    key: InboxGate["key"];
    states: InboxGate["states"];
  },
): Promise<InboxOutcome> {
  const { actor: actorUri, activity } = parsed;
  if (!DOMAIN_BLOCKED_ADMITS.has(activity.type)) {
    return { status: 202, reason: "domain-blocked" };
  }
  const none = {
    document: NO_FETCH,
    context: NO_FETCH,
    webfinger: NO_FETCH,
    capped: () => NO_FETCH,
    offerSigner: () => {},
  };
  const served = new Map<string, ServedKey>();
  const verified = await verify(deps, request, headers, none, served, true, context.key);
  if ("status" in verified) {
    return verified.reason === "key-gone" || verified.reason === "key-refused"
      ? { status: 401, reason: "key-not-stored" }
      : verified;
  }
  const { key } = verified;
  const fromStore = key.id === null ? undefined : served.get(key.id.href);
  if (fromStore === undefined || fromStore.key !== key || fromStore.owner !== actorUri) {
    return { status: 401, reason: "not-key-owner" };
  }
  if (originOf(actorUri) === context.origin) {
    return { status: 401, reason: "local-actor" };
  }
  if (!sameOrigin(activity.id, actorUri)) {
    return { status: 202, reason: "foreign-id" };
  }
  return apply(deps, {
    activity,
    target: parsed.target,
    actorUri,
    actor: null,
    origin: context.origin,
    loaders: none,
    state: context.state,
    budget: context.budget,
    body: parsed.body,
    states: context.states,
    settle: goneSettler(deps.store, deps.build, deps.now),
    receivedAt: request.receivedAt,
  });
}

// A 410 at the activity's own actor's URI answers 202, as the actor will not come back.
async function ownerDocument(
  uri: string,
  key: CryptographicKey,
  pem: string,
  loaders: Pick<RemoteLoaders, "document" | "context">,
  settle?: (fetched: FetchedActor) => Promise<GoneSettled>,
): Promise<{ input: RemoteActorInput } | InboxOutcome> {
  const fetched = await fetchActor(uri, loaders.document, loaders.context);
  if (fetched.kind === "transient") {
    return { status: 503, reason: "actor-unavailable" };
  }
  if (fetched.kind === "gone" && settle !== undefined) {
    const gone = await settle(fetched);
    if (gone.at) {
      return { status: 202, reason: "actor-gone", jobsPending: gone.jobsPending };
    }
  }
  if (fetched.kind !== "ok") {
    return { status: 401, reason: "actor-unusable" };
  }
  if (fetched.input === null) {
    return { status: 202, reason: "invalid-actor" };
  }
  const keys = withVerifiedReference(fetched.input.keys, fetched.actor.publicKeyIds, key, pem, uri);
  if (!keys.some((listed) => listed.id === key.id?.href && listed.pem === pem)) {
    return { status: 401, reason: "not-key-owner" };
  }
  return { input: { ...fetched.input, keys } };
}

type Relay = {
  activity: InboundActivity | Dereference;
  // Of the bytes the signature covers.
  body: Json;
  actorUri: string;
  signerUri: string;
  origin: string;
  key: CryptographicKey;
  pem: string;
  fromStore: ServedKey | undefined;
  loaders: RemoteLoaders;
  state: FederationState;
  budget: FetchBudget;
  states: InboxGate["states"];
  settle: SettleGone;
  receivedAt: number;
};

// A relay: the HTTP signer is not the actor (ID-1, judged on the signer). Only a Delete of an object is applied, and
// only the Store's relayedDelete decides what it may apply to. Any other relay, and a present proof that does not hold,
// is dropped with 202 before any Store call, as Mastodon's inbox answers 202 and drops a relay it cannot verify; a 401
// would only be retried.
async function relayed(deps: InboundDeps, relay: Relay): Promise<InboxOutcome> {
  const {
    activity,
    body: json,
    actorUri,
    signerUri,
    origin,
    key,
    pem,
    fromStore,
    loaders,
    state,
    budget,
    states,
    settle,
    receivedAt,
  } = relay;
  if (originOf(signerUri) === null || originOf(signerUri) === origin) {
    return { status: 401, reason: "not-key-owner" };
  }
  if (activity.type === "Delete" && !sameOrigin(activity.id, actorUri)) {
    return { status: 202, reason: "foreign-id" };
  }
  if (fromStore?.key !== key) {
    const owned = await ownerDocument(signerUri, key, pem, loaders);
    rethrowStoreError(state);
    if ("status" in owned) {
      return owned;
    }
  }
  if (activity.type !== "Delete") {
    return { status: 202, reason: "relay-not-applied", dropped: true };
  }
  let actor: RemoteActorInput | null = null;
  let proven = false;
  if (hasAuthorProof(json)) {
    // Mastodon 4.7.7 proves no relay of either shape.
    if (describesItsIdTwice(json) || leavesKeyUndefined(json)) {
      return { status: 202, reason: "proof-invalid", dropped: true };
    }
    const fetched = await fetchActor(actorUri, loaders.document, loaders.context);
    rethrowStoreError(state);
    if (fetched.kind === "transient") {
      return { status: 503, reason: "actor-unavailable" };
    }
    if (fetched.kind !== "ok" || fetched.input === null) {
      const gone = await settle(fetched, actorUri, states.actor.revision);
      return { status: 202, reason: "author-unusable", dropped: true, jobsPending: gone.jobsPending };
    }
    const verdict = await verifyAuthorProof(
      json,
      { id: activity.id, actor: actorUri, object: activity.object },
      JSON.parse(fetched.input.raw) as unknown,
      receivedAt,
    );
    if (!verdict) {
      return { status: 202, reason: "proof-invalid", dropped: true };
    }
    const checked = await confirmed(deps, loaders, fetched.input, states.actor);
    rethrowStoreError(state);
    if ("status" in checked) {
      return checked;
    }
    actor = checked.input;
    proven = true;
  }
  return apply(deps, {
    activity: {
      type: "RelayedDelete",
      id: activity.id,
      object: activity.object,
      atomUri: activity.atomUri ?? null,
      proven,
      ...(proven ? { body: relayedOnward(json) } : {}),
    },
    target: null,
    actorUri,
    actor,
    origin,
    loaders,
    state,
    budget,
    body: json,
    states,
    settle,
    receivedAt,
  });
}

// An actor with no stored row whose confirmation may pass later answers 503; a refused one is handed on unconfirmed and
// the Store stores nothing of it. A stored actor keeps its handle either way.
async function confirmed(
  deps: InboundDeps,
  loaders: RemoteLoaders,
  input: RemoteActorInput,
  stored: ActorState,
): Promise<{ input: RemoteActorInput } | InboxOutcome> {
  const checked = await confirmedInput(loaders, input, stored.handle, deps.domain);
  return stored.handle === null && checked.outcome === "transient"
    ? { status: 503, reason: "actor-unavailable" }
    : { input: checked.input };
}

type Application = {
  activity: InboundActivity | Dereference;
  target: string | null;
  actorUri: string;
  actor: RemoteActorInput | null;
  profile?: RemoteProfileInput | null;
  keepsCollections?: true;
  origin: string;
  loaders: RemoteLoaders;
  state: FederationState;
  budget: FetchBudget;
  body: Json;
  states: InboxGate["states"];
  settle: SettleGone;
  receivedAt: number;
};

// Steps 5 and 6.
async function apply(deps: InboundDeps, application: Application): Promise<InboxOutcome> {
  const { target, actorUri, actor, origin, loaders, state, budget, states } = application;
  const activity = application.activity;
  let jobsDue = false;
  const settle: SettleGone = async (fetched, uri, revision) => {
    const gone = await application.settle(fetched, uri, revision);
    jobsDue ||= gone.jobsPending;
    return gone;
  };
  const ready = await prepare(activity, target, actorUri, origin, loaders, states.target, deps.domain, settle);
  rethrowStoreError(state);
  if (!("type" in ready)) {
    return ready;
  }
  let prepared: InboundActivity = ready;
  const refreshRevisions: NonNullable<Prefetched["revisions"]> = {};
  const prefetched: Prefetched = { statuses: {}, actors: {}, revisions: refreshRevisions };
  // DATA-7: a document the Store wants signed otherwise (an Add's pinned status) is fetched with that key, within the
  // same budget.
  const loadersFor = (need: NonNullable<ReceiveAnswer["need"]>): RemoteLoaders => {
    const prepared = need.prefetch ?? null;
    state.ticket = prepared?.ticket ?? null;
    if (need.signer === undefined) {
      if (prepared !== null) {
        loaders.offerSigner(prepared.signer);
      }
      return loaders;
    }
    return createRemoteLoaders(deps, state, designatedSigner(need.signer), budget, prepared?.signer);
  };
  let result: ReceiveAnswer | undefined;
  for (let round = 0; round < MAX_STORE_ROUNDS; round++) {
    result = await callStore(() =>
      deps.store().receiveActivity(deps.build, {
        now: deps.now(),
        origin,
        actorUri,
        actor,
        ...(application.profile === undefined ? {} : { profile: application.profile }),
        ...(application.keepsCollections === true ? { keepsCollections: true as const } : {}),
        actorRevision: states.actor.revision,
        activity: prepared,
        recipient: deps.recipient,
        prefetched,
      }),
    );
    jobsDue ||= result.jobsPending;
    const need = result.need;
    if (need === undefined) {
      break;
    }
    // Only a proven body may be forwarded; an unproven Delete still applies as its actor's.
    if (need.kind === "proof") {
      if (prepared.type !== "Delete") {
        break;
      }
      const proof = await proveDelete(
        application.body,
        prepared,
        actorUri,
        loadersFor(need),
        application.receivedAt,
        (fetched) => settle(fetched, actorUri, states.actor.revision),
      );
      rethrowStoreError(state);
      if (proof === "transient") {
        return { status: 503, reason: "proof-unavailable", jobsPending: jobsDue };
      }
      prepared = proof ? { ...prepared, proven: application.body } : { ...prepared, signed: false };
      result = undefined;
      continue;
    }
    // afterRevisionRead: the request's memo may hold this document as fetched before the revision read.
    const needLoaders = loadersFor(need);
    const fetched = await fetchNeeded(
      need,
      origin,
      need.state === undefined ? needLoaders : afterRevisionRead(needLoaders),
      deps.domain,
      settle,
    );
    rethrowStoreError(state);
    if (fetched === "transient" && !(need.kind === "actor" && need.refresh === true)) {
      return { status: 503, reason: "object-unavailable", jobsPending: jobsDue };
    }
    if (need.kind === "status") {
      prefetched.statuses[need.uri] = fetched as Prefetched["statuses"][string];
    } else if (need.kind === "collection") {
      prefetched.collections = { ...prefetched.collections, [need.uri]: fetched as FeaturedCollectionInput | null };
    } else {
      prefetched.actors[need.uri] = fetched === "transient" ? null : (fetched as Prefetched["actors"][string]);
      if (need.state !== undefined) {
        refreshRevisions[need.uri] = need.state.revision;
      }
    }
    result = undefined;
  }
  if (result === undefined) {
    return { status: 202, reason: "too-many-fetches", jobsPending: jobsDue };
  }
  if (result.retry === true) {
    return { status: 503, reason: result.reason, jobsPending: jobsDue };
  }
  return {
    status: 202,
    reason: result.reason,
    jobsPending: jobsDue,
    delivers: result.delivers === true,
  };
}

async function proveDelete(
  body: Json,
  activity: { id: string; object: string },
  actorUri: string,
  loaders: RemoteLoaders,
  receivedAt: number,
  settle: (fetched: FetchedActor) => Promise<GoneSettled>,
): Promise<boolean | "transient"> {
  // Not proven before the author's document is fetched, as on the relay.
  if (leavesKeyUndefined(body)) {
    return false;
  }
  const fetched = await fetchActor(actorUri, loaders.document, loaders.context);
  if (fetched.kind === "transient") {
    return "transient";
  }
  if (fetched.kind !== "ok" || fetched.input === null) {
    await settle(fetched);
    return false;
  }
  return verifyAuthorProof(
    body,
    { id: activity.id, actor: actorUri, object: activity.object },
    JSON.parse(fetched.input.raw) as unknown,
    receivedAt,
  );
}

// A local URI is never fetched. An unknown author whose claim WebFinger refuses cannot be stored.
async function fetchNeeded(
  need: NonNullable<ReceiveAnswer["need"]>,
  origin: string,
  loaders: RemoteLoaders,
  instanceDomain: string,
  settle: SettleGone,
): Promise<Prefetched["statuses"][string] | Prefetched["actors"][string] | FeaturedCollectionInput | "transient"> {
  if (originOf(need.uri) === null || originOf(need.uri) === origin) {
    return null;
  }
  if (need.kind === "status") {
    const fetched = await fetchRemoteStatus(need.uri, loaders.document);
    return fetched.kind === "transient" ? "transient" : fetched.kind === "ok" ? fetched.status : null;
  }
  if (need.kind === "collection") {
    return fetchCollection(need.uri, loaders);
  }
  const fetched = await fetchActor(need.uri, loaders.document, loaders.context);
  if (fetched.kind === "gone") {
    await settle(fetched, need.uri, need.state?.revision);
  }
  if (fetched.kind === "transient" || fetched.kind === "gone") {
    return fetched.kind;
  }
  if (fetched.kind !== "ok" || fetched.input === null) {
    return null;
  }
  const stored = need.state?.handle ?? null;
  const checked = await confirmedInput(loaders, fetched.input, stored, instanceDomain);
  if (stored === null && checked.outcome !== "confirmed") {
    return checked.outcome === "transient" ? "transient" : null;
  }
  return checked.input;
}

// ActivityPub::FetchRemoteFeaturedCollectionService. The Store applies it only as its actor's.
async function fetchCollection(
  uri: string,
  loaders: RemoteLoaders,
): Promise<FeaturedCollectionInput | null | "transient"> {
  let document: unknown;
  try {
    document = (await loaders.capped(COLLECTIONS_CAPS)(uri)).document;
  } catch (error) {
    return isTransientLoadError(error) ? "transient" : null;
  }
  if (
    !isObject(document) ||
    !hasActivityStreamsContext(document["@context"]) ||
    document.type !== "FeaturedCollection"
  ) {
    return null;
  }
  const collection = featuredCollectionOf(document);
  return collection?.id === uri ? collection : null;
}

// Fedify has just resolved a key listed by reference to verify the signature, so it is reused, held to the rules
// ownKeys holds embedded keys to (RES-6).
function withVerifiedReference(
  keys: { id: string; pem: string }[],
  listed: URL[],
  key: CryptographicKey,
  pem: string,
  actorUri: string,
): { id: string; pem: string }[] {
  const id = key.id?.href;
  if (
    id === undefined ||
    keys.some((k) => k.id === id) ||
    !listed.slice(0, MAX_PUBLIC_KEYS).some((url) => url.href === id) ||
    (key.ownerId !== null && key.ownerId.href !== actorUri) ||
    !sameOrigin(id, actorUri)
  ) {
    return keys;
  }
  return [...keys, { id, pem }];
}

async function prepare(
  activity: InboundActivity | Dereference,
  target: string | null,
  actorUri: string,
  origin: string,
  loaders: RemoteLoaders,
  targetState: ActorState,
  instanceDomain: string,
  settle: SettleGone,
): Promise<InboundActivity | InboxOutcome> {
  if (activity.type === "Dereference") {
    // Mastodon's permitted_origin.
    if (!sameOrigin(activity.object, actorUri)) {
      return { status: 202, reason: "foreign-object" };
    }
    const fetched = await fetchRemoteStatus(activity.object, loaders.document, activity.activity);
    if (fetched.kind === "transient") {
      return { status: 503, reason: "object-unavailable" };
    }
    if (fetched.kind !== "ok") {
      return { status: 202, reason: "unusable-object" };
    }
    return { type: activity.kind, id: activity.id, object: fetched.status };
  }
  if (activity.type !== "Move") {
    return activity;
  }
  if (target === null || target === actorUri) {
    return { status: 202, reason: "no-target" };
  }
  if (originOf(target) === origin) {
    return { ...activity, target: { local: target } };
  }
  // ID-4.
  const fetched = await fetchActor(target, loaders.document, loaders.context);
  if (fetched.kind === "transient") {
    return { status: 503, reason: "target-unavailable" };
  }
  if (fetched.kind !== "ok" || fetched.input === null) {
    const gone = await settle(fetched, target, targetState.revision);
    return { status: 202, reason: "unknown-target", jobsPending: gone.jobsPending };
  }
  if (!fetched.actor.aliasIds.some((alias) => alias.href === actorUri)) {
    return { status: 202, reason: "not-alias" };
  }
  const checked = await confirmedInput(loaders, fetched.input, targetState.handle, instanceDomain);
  if (targetState.handle === null && checked.outcome === "transient") {
    return { status: 503, reason: "target-unavailable" };
  }
  return { ...activity, target: { document: checked.input, revision: targetState.revision } };
}

// The cutover rollback's check of a spooled request (docs/cutover-runbook.md): the same verification and key ownership
// as receiveInbound (ID-1, OPS-1), without the Store. The legacy instance applies the activity.
export type SpoolVerification =
  | { ok: true; actor: string; activity: Json }
  | { ok: false; transient: boolean; reason: string };

export async function verifySpooledRequest(
  loader: LoaderDeps,
  domain: string,
  request: InboundRequest,
): Promise<SpoolVerification> {
  const headers = new Headers(request.headers);
  const media = parseMediaType(headers.get("content-type") ?? "");
  if (media === null || !isActivityPubMediaType(media)) {
    return { ok: false, transient: false, reason: "not-activitystreams" };
  }
  let text: string;
  let json: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(request.body);
    json = JSON.parse(text);
  } catch {
    return { ok: false, transient: false, reason: "invalid-json" };
  }
  const refusal = jsonTextMalformed(text) ? "malformed" : jsonRefusal(json);
  if (refusal === "malformed") {
    return { ok: false, transient: false, reason: "invalid-json" };
  }
  if (!isObject(json) || refusal !== null) {
    return { ok: false, transient: false, reason: "not-an-object" };
  }
  // What Kopje's inbox would ignore is not handed to the legacy instance either, except a Follow or a Block whose id is
  // past ACTIVITY_ID_LIMIT: the rollback returns the instance to legacy, whose rules take it.
  const envelope = await activityEnvelope(json, {}, signerOf(signatureKeyId(headers)));
  if (!envelope.ok) {
    return { ok: false, transient: false, reason: envelope.reason };
  }
  const actorUri = envelope.actor;
  if (originOf(actorUri) === `https://${domain}`) {
    return { ok: false, transient: false, reason: "invalid-actor" };
  }
  if (envelope.id !== null && !sameOrigin(envelope.id, actorUri)) {
    return { ok: false, transient: false, reason: "foreign-id" };
  }
  const deps = { ...loader, budget: requestBudget(Date.now()) };
  const bounded =
    (base: DocumentLoader): DocumentLoader =>
    async (url, options) =>
      withinBounds(await base(url, options));
  const documentLoader = requireObjectRoot(bounded(createSafeLoader(deps)));
  const signed = new Request(request.url, { method: request.method, headers, body: request.body });
  const loaders = { document: documentLoader, context: bounded(createContextLoader(deps)) };
  let verified: VerifyRequestDetailedResult;
  try {
    verified = await verifyHttpSignature(signed, {
      documentLoader,
      keyCache: resolvingKeys(loaders),
      currentTime: Temporal.Instant.fromEpochMilliseconds(request.receivedAt),
      timeWindow: TIME_WINDOW,
    });
  } catch (error) {
    const failure = loadFailureOf(error);
    if (failure === undefined) {
      throw error;
    }
    return { ok: false, transient: isTransientLoadError(failure), reason: "key-unusable" };
  }
  if (!verified.verified) {
    const reason = verified.reason;
    return reason.type === "keyFetchError"
      ? { ok: false, transient: isTransientKeyFailure(reason.result), reason: "key-unavailable" }
      : { ok: false, transient: false, reason: reason.type };
  }
  const { key } = verified;
  if (key.publicKey === null || key.id === null || (key.ownerId !== null && key.ownerId.href !== actorUri)) {
    return { ok: false, transient: false, reason: "not-key-owner" };
  }
  const pem = await exportSpki(key.publicKey);
  const owned = await ownerDocument(actorUri, key, pem, loaders);
  if ("status" in owned) {
    return { ok: false, transient: owned.status === 503, reason: owned.reason };
  }
  return { ok: true, actor: actorUri, activity: json };
}

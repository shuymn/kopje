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

import { collectionHref } from "../domain/collection-requests";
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
import { describesItsIdTwice, hasAuthorProof, verifyAuthorProof } from "./author-proof";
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
import { typeIs } from "./json-shapes";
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
  parseRemoteStatus,
  STATUS_TYPES,
  statusIdentity,
} from "./remote-status";
import { confirmedInput } from "./resolve";

// Inbound activities: verification, identity, and the shape of each activity, in the Worker; the effects in
// one Store operation (domain/inbox.ts). The same path serves a live POST and the replay of a spooled one.
//
//   1. The Content-Type is an ActivityStreams type (ID-8).
//   2. The HTTP signature verifies with Fedify, against the time the request was received (OPS-1: a spooled request
//      is judged by its spool time), by an RSA or Ed25519 key (a draft-cavage one by an RSA key only), and covers what
//      Mastodon 4.7 requires (verifyHttpSignature). Unsigned or unverifiable: 401, nothing changes (ID-1).
//   3. The body is a JSON object with the ActivityStreams context, a type, an actor and, for any type but Add and
//      Remove, an id (a string or array root is refused, ID-8). A FeatureRequest alone may name no actor (Mastodon
//      4.7.5 sends it so): its actor is then the signature's key id without its fragment, which step 4 requires to be
//      the key's owner (#1589's D24).
//   4. ID-1: the actor is not local, and it owns the verifying key: its document (fetched, or the stored one while
//      fresh) lists the key id, and the key names no other owner. The activity id, when present, has the actor's
//      origin. One exception: a Delete another server relayed (a quoted author's revocation of a quote's stamp,
//      forwarded by a server that holds the quoting status) is signed by its relayer, who must own that key in the
//      same way; it is applied as the actor's only with the actor's own proof (author-proof.ts), and without one it
//      only has the stamp verified again. A proof that does not hold drops the relay: 202, nothing applied, logged
//      (dropped). Any other relay (another type, or an actor's Delete) whose signer owns its key is dropped the same
//      way.
//   5. Per type, what the Store cannot fetch itself: a fresh actor document for an Update of the actor that embeds
//      none (one that embeds its document has it read as a fetched one is and stored without its keys and inboxes,
//      ID-1), the Move target (ID-4), the object of a Create or Update given by id only.
//   6. The Store applies it. It may answer that it needs a document first (the original of a boost it does not have,
//      or that original's author, or the refetch of a stored author a day old): the Worker fetches it within the
//      request's budget, signed as the request's other fetches are (NET-4), and asks again with it (at most
//      MAX_STORE_ROUNDS times). A refetch's failure that may pass is handed on as no document, never answered 503.
//      Every round carries the actor's document and the revision the inbox gate read before it was fetched; the first
//      round that stores the document issues a new revision, so a later round, or a round after another store of the
//      actor committed, stores nothing of it (ID-1, domain/remote-actors.ts DocumentRevision).
//
// Effects are idempotent by natural keys and retractions (ID-7); a refused activity reserves and records nothing.

export type InboundRequest = {
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array;
  // When the request reached the inbox (the spool time on replay).
  receivedAt: number;
};

// 202: done or deliberately ignored (a format or authorization problem, as Mastodon answers); 401: the signature or
// the signer's identity failed; 415: not an ActivityStreams body; 503: a remote fetch failed in a way that may pass.
// dropped: a 202 for a relay whose signer is established but which applies nothing (its author proof does not hold, or
// Kopje applies no relay of its type), or for an LD-signed body outside the vocabulary Mastodon reads it in
// (ld-context), logged as a refusal is (federation/inbox.ts processInbox), as Mastodon drops such a relay after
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

// A Create or Update whose object is given by id only (Mastodon's dereference_object!): fetched before the Store runs.
type Dereference = { type: "Dereference"; kind: "Create" | "UpdateStatus"; id: string; object: string; activity: Json };

// The actor's Update of itself (ID-6). embedded: its object when that is a document of an actor type, whose id is the
// actor's (ID-1), read in the Worker (readEmbeddedActor) and stored without its keys and inboxes; null when the object
// is the actor's URI (Mastodon's dereference_object!) or of another type, and the actor's document is fetched instead.
// Only the Worker reads it: the Store is handed the activity without it (receiveInbound). keepsCollections: an
// LD-signed embedded actor whose featuredCollections the reading renamed because the sender's context leaves the name
// undefined (ldSignedReading's undefinedCollections), given as a collection: the renamed member is dropped from
// `embedded`, and the Store keeps the collections URL it has (upsertEmbeddedActor).
type ActorUpdate = { type: "UpdateActor"; id: string; embedded: Json | null; keepsCollections?: true };

type ParsedActivity = Exclude<InboundActivity, { type: "UpdateActor" }> | Dereference | ActorUpdate;

// signer: the actor was not named, and is the signature's (activityEnvelope).
export type Parsed =
  | { ok: true; actor: string; activity: ParsedActivity; target: string | null; body: Json; signer?: true }
  // actor: the envelope's single actor, when the envelope is usable but its activity is not one Kopje reads.
  | { ok: false; reason: string; deleteOfSelf?: boolean; actor?: string };

// What processInbox read before the request reaches receiveInbound (federation/inbox.ts): the request's headers (read
// only), the parsed body, whether the Store's instance domain blocks cover its actor, the stored key for the
// signature's key id, the preparation of the request's first fetch, and the states of the actor and of a Move's
// target, read before their documents are fetched (the revisions their stores compare, and the handles their claims
// are compared with).
export type InboundGate = {
  headers: Headers;
  parsed: Parsed;
  domainBlocked: boolean;
  key: InboxGate["key"];
  prefetch: InboxGate["prefetch"];
  states: InboxGate["states"];
};

// The URL an activity's own handling fetches first, whatever its key (receiveInbound: an actor's Update that embeds no
// actor fetches the actor's document, a Dereference its object on the actor's origin, a Move its target), for the inbox
// gate's fetch preparation; null when there is none, or the loader would refuse it (fetchableHref). Only a hint: a
// wrong one costs an unused preparation or one more Store call.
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

// Store calls one activity may take: the activity, its boosted original, and that original's author (or the refetch
// of a stale stored one).
const MAX_STORE_ROUNDS = 3;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  return isObject(value) && typeof value.id === "string" ? value.id : null;
}

// The types read as a Like: Misskey's reactions (a Like with _misskey_reaction or content), EmojiReact and
// EmojiReaction (Misskey's isLike, core/activitypub/type.ts). A favourite; the emoji is not kept (as Mastodon).
export const LIKE_TYPES: ReadonlySet<string> = new Set(["Like", "EmojiReact", "EmojiReaction"]);

// An object given as an id, or embedded. Its type absent or null is no type; one given that is no single string is no
// type either, and marked unread (ActivityRef.typeUnread), which only undo reads.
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
  // An exact comparison with the context and each listed context, not a substring match.
  return context === AS_CONTEXT || (Array.isArray(context) && context.some((c) => c === AS_CONTEXT));
}

// An unsigned activity's types, read as given (Mastodon compacts only an LD-signed one).
const AS_GIVEN: TypeReader = (type) => type;

// The activity as received (Mastodon reads an LD-signed one as its compaction, patched toward the body as received;
// one whose context or keys could give what Kopje reads another meaning there is ignored, ldSignedReading): ids as
// strings or objects with an id. Other types and objects Kopje does not store are 'unsupported'.
// The envelope every activity must have before anything reads it: the ActivityStreams context, a string id and type,
// and an actor with an http(s) origin; an LD-signed one, only in the vocabulary Mastodon reads it in, its types (the
// activity's and its embedded object's) as the compaction names them where Kopje shows Mastodon compacts it, as given
// elsewhere, and its names, as members and types, read only where the compaction writes them so (ID-1,
// ldSignedReading): `read` is the body Kopje reads, the activity as received is still what is forwarded and proven.
// Shared by the inbox and the cutover rollback's drain, so neither hands on an activity the other would ignore.
// A FeatureRequest that names no actor (absent, null or a blank string: Mastodon's `@json['actor'].present?`) takes
// `signer`, the actor its signature's key id names (signerOf), and says so (signer: true); without one it is
// incomplete, as any other type without an actor is.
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
      undefinedCollections?: { received: unknown };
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
  const undefinedCollections = "undefinedCollections" in reading ? reading.undefinedCollections : undefined;
  const id = typeof read.id === "string" ? read.id : null;
  const type = typeof read.type === "string" ? readType(read.type) : null;
  const named = idOf(read.actor);
  const unnamed =
    type === "FeatureRequest" &&
    (read.actor === undefined || read.actor === null || (typeof read.actor === "string" && railsBlank(read.actor)));
  const actor = unnamed ? signer : named;
  // ID-6: an Add or Remove may have no id (Mastodon 4.7.5 sends every one so, #1693), and is then read and applied as
  // one with an id; a non-string one reads as none, as Mastodon never reads it. Every other type needs a string id.
  if (actor === null || originOf(actor) === null || type === null || (id === null && !ID_LESS.has(type))) {
    return { ok: false, reason: "incomplete" };
  }
  const envelope = { ok: true as const, actor, id, type, readType, read };
  const kept = undefinedCollections === undefined ? envelope : { ...envelope, undefinedCollections };
  return unnamed ? { ...kept, signer: true } : kept;
}

// The actor a signature's key id names: the key id without its fragment (Mastodon's `<actor>#main-key`), or null.
function signerOf(keyId: string | null): string | null {
  if (keyId === null || !URL.canParse(keyId)) {
    return null;
  }
  const url = new URL(keyId);
  url.hash = "";
  return url.href;
}

// The types an activity may have without an id (ID-6, #1693).
const ID_LESS: ReadonlySet<string> = new Set(["Add", "Remove"]);

// `rules` is for tests of the reading's second layer (ldSignedReading); every caller reads under all of them. `keyId`:
// the request's signature key id (inbox-request.ts signatureKeyId), which names the actor of a FeatureRequest that
// names none (activityEnvelope).
export async function parseActivity(body: Uint8Array, rules: Rules = {}, keyId: string | null = null): Promise<Parsed> {
  let text: string;
  let json: unknown;
  try {
    // RES-2: bytes that are not UTF-8 make a body that does not parse, as Mastodon's inbox refuses them (its request
    // parameters, docs/mastodon-deviations.md); the signature is verified over the bytes as received.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  // RES-2: the work of reading an activity is bounded before anything reads it, an LD-signed body's reading included;
  // a string token with an unpaired surrogate, one a duplicate key hides included, is JSON that does not parse
  // (json-bounds.ts).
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
  // Decided before the envelope, of the body as received; the activity's object is the body read's (#1717).
  const deleteOfSelf = json.type === "Delete" && idOf(json.actor) !== null && idOf(json.object) === idOf(json.actor);
  const envelope = await activityEnvelope(json, rules, signerOf(keyId));
  if (!envelope.ok) {
    return { ok: false, reason: envelope.reason, deleteOfSelf };
  }
  const { actor, id, type, readType, read } = envelope;
  const activity = keepingCollections(activityOf(type, id, actor, read, readType), envelope.undefinedCollections);
  if (activity === null) {
    return { ok: false, reason: "unsupported", deleteOfSelf, actor };
  }
  const target = type === "Move" ? idOf(read.target) : null;
  return envelope.signer === true
    ? { ok: true, actor, activity, target, body: json, signer: true }
    : { ok: true, actor, activity, target, body: json };
}

// An actor's Update of itself whose embedded actor's featuredCollections the LD-signed reading renamed, the sender's
// context leaving the name undefined (ldSignedReading), and which names a collection: Mastodon 4.7.7 reads no
// collections URL from it and clears the one it has, where Kopje keeps it (docs/mastodon-deviations.md). The renamed
// member is dropped, so the received URL is never stored. A rename of a value that names no collection (null, an
// empty string, a number) is read as it is: it clears the URL, as the key's absence does.
function keepingCollections(
  activity: ParsedActivity | null,
  undefinedCollections: { received: unknown } | undefined,
): ParsedActivity | null {
  if (
    activity?.type !== "UpdateActor" ||
    activity.embedded === null ||
    undefinedCollections === undefined ||
    collectionHref(undefinedCollections.received) === null
  ) {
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

// An Add or Remove, with or without an id (ID_LESS). The target is matched against the actor's own collections by
// the Store. A Hashtag is named by its name; an embedded FeaturedCollection or FeaturedItem is read as one (only
// embedded: one given by URI is never fetched); anything else by its id, as a status (Mastodon's Add and Remove read
// any other object as one).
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

// An embedded FeatureAuthorization's collection and member (Delete#delete_feature_authorization!), or null for any
// other object.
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
    // A Follow or a Block whose id is past ACTIVITY_ID_LIMIT is unsupported: its id is stored, named in the answers
    // and recorded as retracted (ID-7, RES-2; docs/mastodon-deviations.md). The Store checks it again.
    case "Follow":
    case "Block":
      return object === null || !withinIdentityBound(id, ACTIVITY_ID_LIMIT) ? null : { type, id, object };
    // An Accept of a QuoteRequest names the stamp it grants in result (Accept#accept_quote!: its first value, by id).
    case "Accept": {
      const result: unknown = Array.isArray(json.result) ? json.result[0] : json.result;
      return { type, id, object: refOf(json.object, readType), result: idOf(result) };
    }
    case "Reject":
    case "Undo":
      return { type, id, object: refOf(json.object, readType) };
    case "Move":
      // The object of a Move is the actor itself (Mastodon ignores any other).
      return object === actor ? { type, id, target: { local: "" } } : null;
    // FEP-044f: the object is the quoted status by id; the instrument, the quoting status, by id or inlined (used
    // only as the actor's own object, in the Store, with its own addressing, never the request's).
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
    // FEP-7aa9: the object is a local account by id, the instrument the actor's collection by id (fetched by the
    // Store's asking when it holds none; an embedded one is not read, as Mastodon fetches it).
    case "FeatureRequest": {
      const instrument = idOf(json.instrument);
      return object === null || instrument === null ? null : { type, id, object, instrument };
    }
    case "Create":
      return statusActivity("Create", id, json);
    case "Update": {
      // An actor updates only itself (ID-6); a status is updated by its author (checked in the Store).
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
      // A remote collection updated by its owner (Update#update_collection, checked in the Store).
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
      // The embedded object's atomUri names the status too (Delete#delete_status), read as its id is.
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
    // A report (Mastodon's ActivityPub::Activity::Flag): its id within ACTIVITY_ID_LIMIT, else unsupported; the
    // objects by id, read as reports.ts flagObjects bounds them (MAX_FLAG_OBJECTS, each within ACTIVITY_ID_LIMIT), and
    // the comment cut by reportComment. The Store checks all of it again (fileRemoteReports). Nothing is fetched.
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

// A KeyCache over the Store: a key a verified actor document listed, with its owner (remote_keys), imported by its
// type (an RSA or Ed25519 PEM-SPKI; any other is not served). A key is served only while fresh (listed within 24
// hours); anyAge is for the exceptions that fetch nothing (a gone actor's Delete, a domain-blocked actor's cleanup, an
// envelope with no usable actor). The gate's key serves exactly the key id it was read for, judged fresh at this lookup
// (ID-1); any other key id is asked of the Store. A key id the Store does not serve is resolved (resolvedKey): its
// owner's document, loaded through the request's loaders, read as an actor's keys are, not recorded in `served`, so its
// owner is judged as for any key Fedify fetches; if it is not found there, Fedify fetches the key itself. When a key
// fails, Fedify fetches it anew past this cache and reads only legacy keys, so verify resolves it once more. Keys
// found are not written back here: the actor document is stored with its keys when the activity is applied.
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

// A KeyCache that only resolves (resolvedKey): verify's second pass, and the rollback drain, which has no Store.
function resolvingKeys(loaders: KeyLoaders): KeyCache {
  return { get: (keyId) => resolvedKey(keyId, loaders), async set() {} };
}

// D4 of the key forms (ID-1): the key `keyId` names, as its owner's document lists it: the document at the key id
// without its fragment, loaded through `loaders` (the request's memo, signer and budget), parsed as an actor whose id is
// exactly that URL, and the key among its keys (remote-actor.ts ownKeys: its Multikeys and legacy keys) under that very
// id, owned by that actor. Anything else (no actor there, a key it does not embed, a load that fails) answers nothing,
// and Fedify fetches the key itself through the same loaders (a key document of its own, an actor at the key URL).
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

// A stored or resolved key, imported by its PEM-SPKI's algorithm (RSA or Ed25519, Fedify's importSpki); null for any
// other.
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

// A Store refusal inside a loader reaches Fedify as a failed fetch; it is maintenance, so it is rethrown for the caller
// to spool or requeue the request.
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

// Used where the Store's key is the only evidence: nothing may be fetched.
const NO_FETCH: DocumentLoader = (url) => Promise.reject(new RefusedFetchError(new URL(url), "Not fetched"));

// ID-1: what an RFC 9421 signature must cover, as Mastodon 4.7 requires (SignedRequest::HttpMessageSignature
// #verify_signature_strength!): the method and the target URI, and the content digest unless the method is GET or HEAD,
// the methods for which Fedify does not compare a covered Content-Digest with the body. Fedify itself requires only
// keyid and created; a draft-cavage signature it holds to (request-target), date and, with a body, digest.
const COVERED = ["@method", "@target-uri"];
const COVERED_WITH_BODY = [...COVERED, "content-digest"];

// Fedify's verifyRequestDetailed, which refuses as an invalid signature a verified RFC 9421 signature that leaves out
// a component COVERED or COVERED_WITH_BODY names (ID-1). Fedify verifies as RFC 9421 exactly the requests with a
// Signature-Input header, and reports the label of the member it verified; that member is read with the parser Fedify
// reads it with. A required component counts only as a string item of that name without parameters: Mastodon 4.7
// compares a component with its parameters serialized, so `"@method";req` is not `@method` there.
// ID-1: a draft-cavage signature verifies with an RSA key only, as Mastodon's (rsa-sha256 and hs2019,
// SignedRequest::HttpSignature). Fedify 2.4.5 verifies it with RSASSA-PKCS1-v1_5 whatever key it found, served, fetched
// or refetched, and WebCrypto's verify throws InvalidAccessError for a key of another algorithm; on that path it is
// the only WebCrypto call on a remote key, so the exception means exactly that the key cannot verify the signature,
// which is answered as a signature that does not verify. Any other error propagates.
// ID-1, RES-2: a document Fedify loads itself (a key it fetches when the keyCache answers none, at the key's URL or as
// its owner's document) is read through the projection (remote-actor.ts actorViewLoader), as every actor Kopje reads,
// with the preloaded contexts alone.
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

// The signature verified with the keys the Store serves, else resolved (storedKeys). When it fails with a key the
// Store served (a key its actor has since replaced under the same id) and the loaders fetch, it is verified once more
// with every key resolved from the current document (resolvingKeys) and `served` emptied, so the key's owner is judged
// as for any fetched key: Fedify's own refetch reads only legacy keys (fetchKeyDetailed). At most two passes; with
// NO_FETCH loaders (anyAge: the Store's key is the only evidence), one.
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
    // A key document whose JSON-LD context could not be loaded.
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
  // Only a key that answers 404 or 410 is gone; anything else (403, a refused document) only fails verification.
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
  // The gate's preparation serves the request's first fetch: its verdict that request alone, its signer every fetch
  // of the request's own loaders.
  const state: FederationState = {
    resolvedUsername: null,
    source: null,
    storeError: null,
    ticket: gate.prefetch?.ticket ?? null,
  };
  const budget = requestBudget(Date.now());
  const loaders = createRemoteLoaders(deps, state, deps.recipient, budget, gate.prefetch?.signer);
  const { parsed, domainBlocked: blocked, key: storedKey, states } = gate;

  // The actor of the bounded envelope is judged before anything is verified, whether or not its type is
  // one Kopje reads, so that no activity of a covered actor (an unsupported or malformed one included) is fetched for.
  // An envelope that names no usable actor cannot be judged, and no handler would read it: it is checked with the
  // Store's keys alone, fetching nothing, and answered as ignored. A request without a valid signature stays refused
  // (ID-1), a wrong signature under a stored key included; one signed with a key id the Store does not hold (a cache
  // miss: no key was served) is ignored as it would be once that key were fetched. An LD-signed body Kopje ignores
  // (ld-context) is logged once, its reason alone, so a server whose activities it ignores is seen.
  // The gate read the block for exactly parsed.actor.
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
  // The key is gone, and the activity is the actor's own Delete. A stored key of any age may speak for the actor
  // only if the actor document itself answers 404 or 410: a live actor is never deleted with a key it no longer
  // lists. Without a stored key the Delete cannot be verified and is answered 202, as Mastodon does, so that servers
  // do not retry it. The key must be the actor's own: another owner's stale key is refused here, as it would be
  // fresh, and never reaches the relay branch (ID-1).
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
      // No stored key (nothing is fetched here): the Delete cannot be verified.
      return verified.reason === "key-gone" || verified.reason === "key-refused"
        ? { status: 202, reason: "unknown-actor-deleted" }
        : verified;
    }
    const recovered = verified.key.id === null ? undefined : served.get(verified.key.id.href);
    if (recovered === undefined || recovered.key !== verified.key || recovered.owner !== parsed.actor) {
      return { status: 401, reason: "not-key-owner" };
    }
  }
  // A stored key of the actor that no longer verifies and whose document is gone: the actor's own document is fetched
  // (one fetch with the key's, which the memo serves when the key is on that document), as Mastodon refetches the
  // actor of a stored key that fails (signature_verification.rb:141). A 410 at its URI deletes it under the gate's
  // revision (ID-1, actor-gone.ts) and the request is answered 202, as the actor will not come back.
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

  // ID-1: the actor is remote and owns the key.
  const { key, pem } = verified;
  if (originOf(actorUri) === origin) {
    return { status: 401, reason: "local-actor" };
  }
  if (key.id === null) {
    return { status: 401, reason: "not-key-owner" };
  }
  // The key came from the Store: its owner is the account whose verified document listed it within 24 hours, or, for
  // a gone actor's Delete, at any time. Otherwise the owner's current document, fetched anew, must list this very
  // key: the same id and the same key material.
  const fromStore = served.get(key.id.href);
  const signerUri =
    fromStore !== undefined && fromStore.key === key ? fromStore.owner : (key.ownerId?.href ?? actorUri);
  // A FeatureRequest that names no actor is the key owner's only when its key id names that owner (activityEnvelope).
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
  // An Update of the actor that embeds its document fetches that document only when its key needs one, as any activity
  // does; one that embeds none fetches it (ID-1).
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
  // The embedded actor, read as a fetched document is, its claim confirmed against the handle the gate read
  // (resolve.ts confirmedInput). One Kopje cannot read applies nothing (202 invalid-actor), as Mastodon's
  // ProcessAccountService drops the Update; a document fetched for the key is still stored, as for any activity.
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
  // An actor's own Delete stores nothing of its document, nor does an Update store the claim of the document it
  // fetched for its key when it stores an embedded one: neither claim is confirmed.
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

// An embedded actor as the Store takes it: without its keys and inboxes (ID-1, RemoteProfileInput).
function profileOf(input: RemoteActorInput): RemoteProfileInput {
  const { keys: _keys, inboxUrl: _inboxUrl, sharedInboxUrl: _sharedInboxUrl, ...profile } = input;
  return profile;
}

// What an actor an instance domain block covers may still do (R38, VIS-30). Only its cleanups (Delete,
// DeleteActor, Undo, Reject) are admitted, and only when they verify against a key the Store already holds, of any
// age, signed by the actor itself; nothing is fetched, the key and the actor's document included (a rotated key fails
// verification). Everything else is ignored before any fetch, as Mastodon refuses a blocked domain before verifying
// (signature_verification.rb:96-99). The Store's gate (inbox.ts receive) holds the actor the same way in every round.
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

// The current document of `uri`, fetched anew, if it lists this very key (the same id and the same key material).
// `settle`: for the activity's own actor, what a gone document does (actor-gone.ts); a 410 at its URI answers
// 202, as the actor will not come back.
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
  // The activity as received (Parsed's body, of the bytes the signature covers).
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
  // When the request reached the inbox (InboundRequest), the instant the author proof is judged at.
  receivedAt: number;
};

// An activity relayed by another server: the HTTP signer is not the actor (Mastodon's forward of a status's or a
// stamp's Delete, signed by a local sharer of the status or the quoting status; of a reply to a local status, Create;
// of an edit of a shared status, Update). The signer owns its key as any actor must (ID-1, judged on the signer): a
// signer that does not answers 401. Only a Delete of an object is applied: any other relay, an actor's Delete included,
// is dropped with 202 once its signer is established, before any Store call, as Mastodon's inbox answers 202 and drops
// a relay it cannot verify, and a 401 would only be retried. With the actor's own proof, verified against a key the
// actor's current document embeds, it is applied as the actor's Delete; without one it is handed on unproven, which can
// only have a stamp verified again. A proof that is present but does not hold (outside every profile, not verifying,
// expired, or its author's document gone or unusable) drops the relay with 202 before any Store call, never handing it
// on unproven: Mastodon drops a relay whose signature does not verify after answering 202, and a 401 would only be
// retried. Only the Store's relayedDelete applies either, and decides again what it may apply to: never an actor or a
// boost, a status only when proven, public or unlisted.
// The actor's document is stored under the actor's revision (the gate read it for the envelope's actor, not for the
// signer, whose document is only checked here).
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
    // Not proven, as Mastodon 4.7.7 proves no relay of that shape, before anything is fetched for it.
    if (describesItsIdTwice(json)) {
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
      ...(proven ? { body: json } : {}),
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

// A document the Store is about to store, with its claim confirmed (confirmedInput) against the handle `stored` read
// before its fetch (InboxGate's states, D4). An actor with no stored row whose confirmation may pass later is answered
// 503 `actor-unavailable`, as a document that may load later; one refused is handed on unconfirmed, and the Store stores
// nothing of it (acceptedHandle: 202, the actor or target unknown). A stored actor keeps its handle either way.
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
  // An UpdateActor's embedded actor (ReceiveInput.profile), absent when it embeds none.
  profile?: RemoteProfileInput | null;
  // The Store keeps the collections URL it has over the profile's (ActorUpdate, ReceiveInput.keepsCollections).
  keepsCollections?: true;
  origin: string;
  loaders: RemoteLoaders;
  state: FederationState;
  budget: FetchBudget;
  // The activity as received, for an author proof the Store asks to have verified (need 'proof').
  body: Json;
  // What the inbox gate read before any document was fetched (InboundGate).
  states: InboxGate["states"];
  // What a gone actor's document does (actor-gone.ts).
  settle: SettleGone;
  // When the request reached the inbox (InboundRequest), the instant an author proof is judged at.
  receivedAt: number;
};

// Steps 5 and 6: what the type needs, and the Store.
async function apply(deps: InboundDeps, application: Application): Promise<InboxOutcome> {
  const { target, actorUri, actor, origin, loaders, state, budget, states } = application;
  const activity = application.activity;
  // Whether a deletion a 410 started (actor-gone.ts) left its purge a batch, or a Store call's answer asked for a round
  // (jobsPending, kept from a call that committed whatever a later one answers): the answer asks for a round.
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
  // The answer prepared the need's fetch: its verdict serves the next request alone, its signer the loaders the need
  // designates. A document the Store wants signed otherwise (an Add's pinned status: by a local follower of its
  // author, else by the instance actor, never the inbox's recipient) is fetched with that key, within the same budget
  // (DATA-7); any other with the request's loaders, which take the signer while they have none resolved. A need
  // without a preparation (a Store of another build) is fetched as without one: the loaders read what they lack.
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
    // Only a proven body may be forwarded (proveDelete); an unproven Delete still applies as its actor's.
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
    // A need that carries a revision read in this round's answer, after the request's first fetches, takes a fresh
    // memo: the request's may hold this document as fetched before that read (afterRevisionRead).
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

// Whether the author proof the body of the actor's own Delete carries verifies against a key the actor's current
// document embeds, judged at `receivedAt` (author-proof.ts); 'transient' when that may change.
async function proveDelete(
  body: Json,
  activity: { id: string; object: string },
  actorUri: string,
  loaders: RemoteLoaders,
  receivedAt: number,
  settle: (fetched: FetchedActor) => Promise<GoneSettled>,
): Promise<boolean | "transient"> {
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

// A document the Store asked for, fetched through the request's loaders: a status (null if it cannot be one) or an
// actor (null if it cannot be stored, 'gone' if it answered 404 or 410; a 410 at its URI is settled under the need's
// revision, a stale author's, actor-gone.ts). A local URI is never fetched. An actor's claim is confirmed
// (confirmedInput): an unknown author (no state) whose claim WebFinger refuses cannot be stored (null), and one whose
// confirmation may pass later is 'transient'; a stale stored author's refresh keeps its handle on either.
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

// A FeatureRequest's instrument (ActivityPub::FetchRemoteFeaturedCollectionService): one document under
// COLLECTIONS_CAPS, of the ActivityStreams context, typed FeaturedCollection and of the id asked for, read as an
// embedded one is (featured-collections.ts); null otherwise, 'transient' when fetching again may succeed. The Store
// applies it only as its actor's (remote-featured-collections.ts).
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

// An actor may list a key by reference (publicKey: "<key URL>") rather than embed it. Fedify has just resolved that
// reference to verify the signature, so the verified key is reused instead of fetched again: it is kept if the actor
// lists its id among the first MAX_PUBLIC_KEYS of publicKey (the rule ownKeys holds embedded keys to, so one store
// writes at most that many more, RES-6), the key names no other owner, and its id has the actor's origin.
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

// What a type needs beyond the activity itself. targetState: a Move target's, read by the inbox gate before this
// fetch: its revision is stored with the document it compares against and is the expectation a 410 at its URI is
// settled under (actor-gone.ts), and its handle spares the confirmation of an unchanged claim (a new target whose
// claim is refused stores nothing: 202 unknown-target).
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
    // The object of the actor's own activity: only on the actor's origin (Mastodon's permitted_origin).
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
  // ID-4: the target is fetched anew and must list the actor among its aliases.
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

// The cutover rollback's check of a spooled request (docs/cutover-runbook.md): the same signature verification and
// key ownership rule as receiveInbound (ID-1, against the time the request was spooled, OPS-1), without the Store:
// keys are fetched anew, unsigned, within the request budget and the JSON bounds, and nothing is recorded. Only the
// request is judged here; the legacy instance applies the activity. transient: may pass if tried again later.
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
    // As parseActivity reads it: bytes that are not UTF-8 make a body that does not parse.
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
  // What Kopje's inbox would ignore is not handed to the legacy instance either, except a Follow or a Block whose id
  // is past ACTIVITY_ID_LIMIT: the rollback returns the instance to legacy, whose rules take it. What it reads is read
  // alike: a FeatureRequest that names no actor takes the one its signature's key id names, as parseActivity reads it
  // on the inbox. The key-owner rule below refuses any other owner of the key, which the inbox refuses for such a
  // request too (receiveInbound).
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
  // The owner's document is read as any actor is (ownerDocument); the context loader reaches no read (F1).
  const loaders = { document: documentLoader, context: bounded(createContextLoader(deps)) };
  let verified: VerifyRequestDetailedResult;
  try {
    // Keys are resolved as on the inbox (storedKeys), with no Store: no key is served from it, so no second pass.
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

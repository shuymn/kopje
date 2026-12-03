import {
  type DocumentLoader,
  exportSpki,
  FetchError,
  importMultibaseKey,
  importPem,
  preloadedContexts,
  type RemoteDocument,
} from "@fedify/fedify";
import { type Actor, getActorTypeName, isActor, lookupObject, Multikey } from "@fedify/vocab";

import { collectionValue } from "../domain/collection-requests";
import { ACTOR_URI_LIMIT } from "../domain/profile-bounds";
import type { Handle, RemoteActorInput, RemoteFeaturePolicyInput } from "../domain/remote-actors";
import { hostDomain, normalizeDomain } from "../platform/domain-name";
import { boundedHref, httpUrl } from "../platform/http-url";
import { DOMAIN_BYTES, isRemoteUsername, isStorableActorId, REMOTE_USERNAME_LIMIT } from "../platform/identity-bounds";
import { withinJsonBounds } from "../platform/json-bounds";
import { railsBlank } from "../platform/rails-blank";
import { railsBoolean } from "../platform/rails-boolean";
import { storedDisplayName, storedProfileDescription, storedProfileUrl, storedText } from "../platform/stored-bounds";
import { sanitizeRemoteBio } from "../security/html";
import { isObject, railsTime } from "./json-shapes";
import { remoteDescription } from "./lang-string";
import { isTransientLoadError, RefusedFetchError } from "./loader";
import { emojiCandidates } from "./remote-emoji";
import { policyHalf } from "./remote-status";

// Remote actors as Kopje stores them: fetched through the safe loader (NET-1, ID-8), parsed by Fedify's lookupObject,
// which checks the parsed id against the document's origin (ID-2), and reduced to bounded, safe columns.

// Raw caps (RES-1): the display name is plain text and is cut (storedDisplayName), as Mastodon cuts what it
// receives. Text is stored as platform/stored-bounds.ts storedText writes it.
// Actor ids and inbox URLs (RES-6): a delivery target is an inbox and, for a silent recipient, an actor id, so their
// length bounds a target. This cap is Kopje's own interoperability policy, not another server's behaviour: Mastodon
// sets no length limit, and Misskey stores inbox URLs in 512-character columns. Real servers use far shorter URLs.
// A serialized URL is ASCII, so its length is its size in bytes.
export const INBOX_URL_LIMIT = 2048;
export { ACTOR_URI_LIMIT };

export type FetchedActor =
  | { kind: "ok"; actor: Actor; input: RemoteActorInput | null }
  // Fetching again may succeed (timeout, network error, 5xx).
  | { kind: "transient" }
  // The document answers 404 or 410: the actor is gone. url: the URL that answered, after the same-origin redirects
  // the safe loader follows (its FetchError's, loader.ts readDocument); only a 410 at the actor URI itself starts a
  // deletion (actor-gone.ts).
  | { kind: "gone"; status: 404 | 410; url: string }
  // Refused, or not an actor with exactly this id.
  | { kind: "unusable" };

// Loads the actor at uri. The document is loaded once through `loader` and handed to lookupObject, which therefore
// never falls back to its own WebFinger lookup (that would fetch outside the safe loader). An actor whose id is not
// exactly uri is unusable. Its read loads no JSON-LD context (readActor), so `_contextLoader` is not called.
export async function fetchActor(
  uri: string,
  loader: DocumentLoader,
  _contextLoader: DocumentLoader,
): Promise<FetchedActor> {
  const loaded = await loadActor(uri, loader, _contextLoader);
  return loaded.kind === "ok"
    ? { kind: "ok", actor: loaded.actor, input: await remoteActorInput(loaded.actor, loaded.document) }
    : loaded;
}

type ReadActor = { kind: "ok"; actor: Actor; document: unknown } | { kind: "transient" } | { kind: "unusable" };

// fetchActor's load and parse, without reading the document into a remote account's columns: the parsed actor and
// the document as loaded.
export async function loadActor(
  uri: string,
  loader: DocumentLoader,
  _contextLoader: DocumentLoader,
): Promise<ReadActor | Extract<FetchedActor, { kind: "gone" }>> {
  let remote: RemoteDocument;
  try {
    remote = await loader(uri);
  } catch (error) {
    const status = error instanceof FetchError ? error.response?.status : undefined;
    if (error instanceof FetchError && (status === 404 || status === 410)) {
      return { kind: "gone", status, url: error.url.href };
    }
    return { kind: isTransientLoadError(error) ? "transient" : "unusable" };
  }
  return readActor(uri, remote);
}

// The members of an actor or key document Fedify is handed (actorProjection), by their literal spelling, each with what
// reads it from Fedify's object (test-node/actor-members.test.ts holds every Actor property remote-actor.ts and
// inbound.ts read to an entry). Every member outside this inventory, in any spelling, is read from the document's JSON
// by spelling (profileUrl, profileImage, collection-requests.ts collectionUri and namedMove, sharedInboxUri,
// claimedHandle, emojiCandidates, remoteActorInput's flags) or not at all.
const FEDIFY_MEMBERS: Readonly<Record<string, string>> = {
  "@context": "ACTOR_VIEW_CONTEXT, never the document's own",
  id: "lookupObject's id check (ID-2), readActor",
  type: "Fedify's dispatch to an Actor or key class, getActorTypeName",
  preferredUsername: "claimedHandle",
  inbox: "remoteActorInput",
  name: "remoteActorInput",
  summary: "remoteActorInput",
  alsoKnownAs: "inbound.ts Move",
  publicKey: "ownKeys; the HTTP signature's and the LD signature's key (ID-1)",
  assertionMethod: "ownKeys; the author proof's key (ID-1)",
  owner: "a key entry's or a key document's owner",
  controller: "a Multikey entry's controller",
  publicKeyPem: "a legacy key's material",
  publicKeyMultibase: "a Multikey's material",
};

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";
const SECURITY_CONTEXT = "https://w3id.org/security/v1";

// The one context of every projection: preloaded documents and inline definitions only, no scoped context, and no
// base, so no relative IRI is resolved (RES-2; test/remote-actor-view.test.ts holds it to that).
export const ACTOR_VIEW_CONTEXT = [
  AS_CONTEXT,
  SECURITY_CONTEXT,
  {
    "@base": null,
    Key: "sec:Key",
    Multikey: "sec:Multikey",
    assertionMethod: { "@id": "sec:assertionMethod", "@type": "@id", "@container": "@set" },
    controller: { "@id": "sec:controller", "@type": "@id" },
    publicKeyMultibase: { "@id": "sec:publicKeyMultibase", "@type": "sec:multibase" },
  },
] as const;

// Mastodon's ProcessAccountService::MAX_PUBLIC_KEYS (v4.7.5): it takes that many entries of each key property,
// references and nulls counted, before it reads any.
export const MAX_PUBLIC_KEYS = 10;
// Mastodon's ALSO_KNOWN_AS_HARD_LIMIT (v4.7.5): the aliases it reads.
export const MAX_ALIASES = 256;
// The longest key material imported, in UTF-16 code units (RES-2, docs/mastodon-deviations.md): an RSA-16384 PEM is
// about 2,900, an RSA-11776 Multikey 2,033 digits.
export const KEY_PEM_CHARS = 8192;
export const KEY_MULTIBASE_CHARS = 2048;

// The importer of each key form: Fedify's, which its parser calls again on what is kept.
export type KeyImporters = {
  pem: (material: string) => Promise<unknown>;
  multibase: (material: string) => Promise<unknown>;
};
const FEDIFY_IMPORTERS: KeyImporters = { pem: importPem, multibase: importMultibaseKey };

// Each type a form is read in: the compact name, the prefixed name and the full IRI (docs/mastodon-deviations.md),
// mapped to the compact name ACTOR_VIEW_CONTEXT defines.
function spellings(names: readonly string[], prefix: string, base: string): ReadonlyMap<string, string> {
  return new Map(
    names.flatMap((n): [string, string][] => [
      [n, n],
      [`${prefix}:${n}`, n],
      [`${base}${n}`, n],
    ]),
  );
}
const ACTOR_TYPES = spellings(["Application", "Group", "Organization", "Person", "Service"], "as", `${AS_CONTEXT}#`);
const MULTIKEY_TYPES = spellings(["Multikey"], "sec", "https://w3id.org/security#");
const LEGACY_KEY_TYPES = spellings(["Key", "CryptographicKey"], "sec", "https://w3id.org/security#");

// The compact name of the first string of `value` (a string or an array) that is one of the form's spellings.
function typeOf(value: unknown, kinds: ReadonlyMap<string, string>): string | undefined {
  for (const type of Array.isArray(value) ? value : [value]) {
    if (typeof type === "string" && kinds.has(type)) {
      return kinds.get(type);
    }
  }
  return undefined;
}

const absent = (value: unknown): boolean => value === undefined || value === null;

// An absolute http(s) IRI, as written; else undefined (a relative one can match no key id or actor).
function iri(value: unknown): string | undefined {
  return typeof value === "string" &&
    (value.startsWith("https://") || value.startsWith("http://")) &&
    URL.canParse(value)
    ? value
    : undefined;
}

// Mastodon's value_or_id: an object's `id`, else the value.
const valueOrId = (value: unknown): unknown => (isObject(value) ? value.id : value);

// Whether a root @context is, or as an array includes, `url` (Mastodon's equals_or_includes?).
function includes(context: unknown, url: string): boolean {
  return Array.isArray(context) ? context.includes(url) : context === url;
}

// Whether Addressable 2.9.2, which Mastodon's valid_collection_uri parses with, reads a non-empty valid host in an
// http(s) IRI as written (Addressable::URI.parse and #validate, uri.rb). Its authority is what follows `//` up to the
// first `/`, `?` or `#` (a backslash or whitespace is no delimiter, as the URL parser takes them); its userinfo runs to
// the last `@` outside brackets and its port is a trailing `:` and digits (port= refuses any other); validate refuses a
// host holding `<`, `>`, `{`, `}`, `/`, `\`, `?`, `#`, `@`, `"` or whitespace, and a bracketed literal holding any but
// unreserved characters, sub-delims and `:`. Kopje reads whitespace as JavaScript does (Ruby's [[:space:]] is Unicode's
// too). So `https:///a.example/inbox`, `https://\a.example/inbox` and `https://a.\texample/inbox` name no host, where
// the URL parser would read `a.example`.
function addressableHost(url: string): boolean {
  const rest = url.slice(url.indexOf("//") + 2);
  const authority = rest.slice(0, rest.search(/[/?#]|$/));
  const hostPort = authority.replace(/^[^[\]]*@/, "");
  const port = /:([^:@[\]]*)$/.exec(hostPort);
  if (port !== null && port[1] !== "" && !/^[0-9]+$/.test(port[1]!)) {
    return false;
  }
  const host = port === null ? hostPort : hostPort.slice(0, port.index);
  const literal = /^\[(.*)\]$/.exec(host);
  return (
    host !== "" &&
    !/[<>{}/\\?#@"\s]/.test(host) &&
    (literal === null || /^[A-Za-z0-9\-._~!$&'()*+,;=:]*$/.test(literal[1]!))
  );
}

// The personal inbox an actor document names, as Mastodon 4.7.5's valid_collection_uri picks it
// (process_account_service.rb:235-243): the first entry of an array, an object's `id`, an absolute http(s) IRI whose
// written host Addressable reads (addressableHost), as the URL parser writes it. `href` is that URL within
// INBOX_URL_LIMIT; `overLong` that it is past it, which by Kopje's policy makes the actor unusable
// (remoteActorInput), since nothing could be delivered to it. Any other value is no inbox, and the account is stored
// without one, as Mastodon stores ''.
function projectedInbox(value: unknown): { href: string | undefined; overLong: boolean } {
  const url = iri(valueOrId(Array.isArray(value) ? value[0] : value));
  if (url === undefined || !addressableHost(url)) {
    return { href: undefined, overLong: false };
  }
  const href = new URL(url).href;
  return href.length <= INBOX_URL_LIMIT ? { href, overLong: false } : { href: undefined, overLong: true };
}

const REFUSED = Symbol("refused");

// A text member (name, summary, preferredUsername) as Mastodon reads `(@json[name] || '')`: a string; null, false or
// absent is none; an array of strings, its nulls left out, is read as Fedify reads it (its first value,
// docs/mastodon-deviations.md); any other value is REFUSED (Mastodon's save fails on a Hash).
function textMember(value: unknown): string | string[] | undefined | typeof REFUSED {
  if (absent(value) || value === false) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const strings = value.filter((entry) => entry !== null);
    if (!strings.every((entry) => typeof entry === "string")) {
      return REFUSED;
    }
    return strings.length === 0 ? undefined : strings;
  }
  return REFUSED;
}

async function imports(importer: (material: string) => Promise<unknown>, material: string): Promise<boolean> {
  try {
    await importer(material);
    return true;
  } catch {
    return false;
  }
}

type Projected = Record<string, unknown>;

// An embedded legacy key, as Mastodon's legacy_public_keys reads it (process_account_service.rb:386-396): a reference
// (an IRI) is kept as one; an object only with its literal `owner` the actor, an IRI `id` and a string `publicKeyPem`
// within KEY_PEM_CHARS that Fedify imports. Its `type` is not read.
async function legacyEntry(entry: unknown, actor: string, importers: KeyImporters): Promise<unknown> {
  if (typeof entry === "string") {
    return iri(entry);
  }
  if (!isObject(entry) || entry.owner !== actor) {
    return undefined;
  }
  const id = iri(entry.id);
  const pem = entry.publicKeyPem;
  if (
    id === undefined ||
    typeof pem !== "string" ||
    pem.length > KEY_PEM_CHARS ||
    !(await imports(importers.pem, pem))
  ) {
    return undefined;
  }
  return { id, type: "Key", owner: actor, publicKeyPem: pem };
}

// An embedded Multikey, as Mastodon's fep_521a_public_keys reads it (process_account_service.rb:419-427): a reference
// is kept as one; an object only typed Multikey, with its literal `controller` the actor, an IRI `id` and a string
// `publicKeyMultibase` within KEY_MULTIBASE_CHARS that Fedify imports.
async function multikeyEntry(entry: unknown, actor: string, importers: KeyImporters): Promise<unknown> {
  if (typeof entry === "string") {
    return iri(entry);
  }
  if (!isObject(entry) || typeOf(entry.type, MULTIKEY_TYPES) === undefined || entry.controller !== actor) {
    return undefined;
  }
  const id = iri(entry.id);
  const material = entry.publicKeyMultibase;
  if (
    id === undefined ||
    typeof material !== "string" ||
    material.length > KEY_MULTIBASE_CHARS ||
    !(await imports(importers.multibase, material))
  ) {
    return undefined;
  }
  return { id, type: "Multikey", controller: actor, publicKeyMultibase: material };
}

// The first MAX_PUBLIC_KEYS entries of a key property (a single value is one), nulls counted, each read by `read`.
async function keyEntries(value: unknown, read: (entry: unknown) => Promise<unknown>): Promise<unknown[] | undefined> {
  if (absent(value)) {
    return undefined;
  }
  const kept: unknown[] = [];
  for (const entry of (Array.isArray(value) ? value : [value]).slice(0, MAX_PUBLIC_KEYS)) {
    const projected = absent(entry) ? undefined : await read(entry);
    if (projected !== undefined) {
      kept.push(projected);
    }
  }
  return kept;
}

// The members given a value, each one FEDIFY_MEMBERS lists.
function defined(members: Projected): Projected {
  return Object.fromEntries(
    Object.entries(members).filter(([key, value]) => value !== undefined && Object.hasOwn(FEDIFY_MEMBERS, key)),
  );
}

// The only form of an actor or key document Fedify is handed (readActor, actorViewLoader, author-proof.ts
// verifyAuthorProof), docs/threat-model.md RES-2 and ID-1: each member of FEDIFY_MEMBERS read by its literal spelling,
// as Mastodon 4.7.5 reads it, under ACTOR_VIEW_CONTEXT; no context the document supplies, root or nested, is applied.
// Its root @context only admits it. {} (no id: Fedify reads nothing) for any other document. In order:
//   - past the JSON bounds (RES-2): {};
//   - an actor (its type, or an array's first matching string, an actor type in any of its spellings): admitted when
//     its root @context includes ActivityStreams (Mastodon's supported_context?) and its id is an absolute http(s) IRI;
//     its text members as textMember reads them (one REFUSED refuses the actor); its inbox as projectedInbox reads it;
//     the first MAX_ALIASES aliases that are IRIs, an object's `id` included; the first MAX_PUBLIC_KEYS entries of
//     each key property (legacyEntry, multikeyEntry);
//   - a document typed Multikey without a legacy key type: {} (Fedify's HTTP key lookup asks for a CryptographicKey);
//   - any other document, as Mastodon's FetchRemoteKeyService admits a key: a root @context including ActivityStreams,
//     or security/v1 with an `owner`; an IRI `id`, an IRI owner (value_or_id) and a string publicKeyPem within
//     KEY_PEM_CHARS that Fedify imports; its type is not read.
// Key material's length is checked before it is imported, so at most 2 × MAX_PUBLIC_KEYS imports per projection, each
// within its cap. Strings are copied and every object is new: the document is never changed or shared.
export async function actorProjection(
  document: unknown,
  importers: KeyImporters = FEDIFY_IMPORTERS,
): Promise<Projected> {
  if (!isObject(document) || !withinJsonBounds(document)) {
    return {};
  }
  const context = document["@context"];
  const actorType = typeOf(document.type, ACTOR_TYPES);
  if (actorType !== undefined) {
    const id = iri(document.id);
    if (!includes(context, AS_CONTEXT) || id === undefined) {
      return {};
    }
    const name = textMember(document.name);
    const summary = textMember(document.summary);
    const username = textMember(document.preferredUsername);
    if (name === REFUSED || summary === REFUSED) {
      return {};
    }
    const aliases = document.alsoKnownAs;
    return defined({
      "@context": ACTOR_VIEW_CONTEXT,
      id,
      type: actorType,
      // A preferredUsername in another shape is none: the handle is then read from `webfinger` (claimedHandle).
      preferredUsername: username === REFUSED ? undefined : username,
      inbox: projectedInbox(document.inbox).href,
      name,
      summary,
      alsoKnownAs: absent(aliases)
        ? undefined
        : (Array.isArray(aliases) ? aliases : [aliases])
            .slice(0, MAX_ALIASES)
            .map((alias) => iri(valueOrId(alias)))
            .filter((alias) => alias !== undefined),
      publicKey: await keyEntries(document.publicKey, (entry) => legacyEntry(entry, id, importers)),
      assertionMethod: await keyEntries(document.assertionMethod, (entry) => multikeyEntry(entry, id, importers)),
    });
  }
  if (typeOf(document.type, MULTIKEY_TYPES) !== undefined && typeOf(document.type, LEGACY_KEY_TYPES) === undefined) {
    return {};
  }
  if (!(includes(context, AS_CONTEXT) || (includes(context, SECURITY_CONTEXT) && !absent(document.owner)))) {
    return {};
  }
  const id = iri(document.id);
  const owner = iri(valueOrId(document.owner));
  const pem = document.publicKeyPem;
  if (
    id === undefined ||
    owner === undefined ||
    typeof pem !== "string" ||
    pem.length > KEY_PEM_CHARS ||
    !(await imports(importers.pem, pem))
  ) {
    return {};
  }
  return { "@context": ACTOR_VIEW_CONTEXT, id, type: "Key", owner, publicKeyPem: pem };
}

// Fedify's preloaded contexts, and nothing else: no fetch, no shared cache. The context loader of every read of a
// projection, which names no other.
export const preloadedContextLoader: DocumentLoader = (url) => {
  const document = preloadedContexts[url];
  return document === undefined
    ? Promise.reject(new RefusedFetchError(new URL(url), "Not a preloaded JSON-LD context"))
    : Promise.resolve({ document, documentUrl: url, contextUrl: null });
};

// The answer each path's document loader gives Fedify for `url` (readActor, actorViewLoader, author-proof.ts
// verifyAuthorProof), as it gives it, observed with the URL by the tests that hold it to the projection of the document
// served there (test/actor-witness.ts observeHandOff); `observe` is null outside them.
export type HandOffPath = "readActor" | "actorViewLoader" | "authorProof";
export const fedifyHandOff: {
  observe: ((path: HandOffPath, url: string, answer: RemoteDocument) => void) | null;
} = { observe: null };
export function handOff(path: HandOffPath, url: string, answer: RemoteDocument): RemoteDocument {
  fedifyHandOff.observe?.(path, url, answer);
  return answer;
}

// `loader` answering each document as actorProjection gives it: the loader Fedify is handed where it loads documents
// itself (inbound.ts verifyHttpSignature: a key it fetches, at the key's URL or as its owner's document).
export function actorViewLoader(loader: DocumentLoader): DocumentLoader {
  return async (url, options) => {
    const remote = await loader(url, options);
    return handOff("actorViewLoader", url, {
      ...remote,
      contextUrl: null,
      document: await actorProjection(remote.document),
    });
  };
}

// An actor document as served at `uri`, parsed by Fedify's lookupObject over a loader that answers its projection
// (actorProjection) alone, its contexts the preloaded ones: nothing is fetched. lookupObject asks its loader only for
// the URI it was given (as it parses it: without verifyPortableObject it takes no portable path), and never falls back
// to its own WebFinger lookup, which would fetch outside the safe loader. An actor whose id is not exactly uri is
// unusable. The document answered is the one served.
async function readActor(uri: string, served: RemoteDocument): Promise<Exclude<ReadActor, { kind: "transient" }>> {
  const view = { ...served, contextUrl: null, document: await actorProjection(served.document) };
  let object: unknown;
  try {
    object = await lookupObject(uri, {
      documentLoader: (url) => Promise.resolve(handOff("readActor", url, view)),
      contextLoader: preloadedContextLoader,
    });
  } catch {
    return { kind: "unusable" };
  }
  if (!isActor(object) || object.id?.href !== uri) {
    return { kind: "unusable" };
  }
  return { kind: "ok", actor: object, document: served.document };
}

// The actor document an activity embeds (an Update(Person)'s object, docs/threat-model.md ID-1), read as a fetched one
// is: readActor, then remoteActorInput. It is served under the actor's URI with the activity's @context before its own
// (`context`), as JSON-LD nests the object in the activity and Mastodon reads it under the activity's compacted
// context, so actorProjection's envelope check sees the activity's ActivityStreams URL. Nothing is fetched, and no
// JSON-LD context is loaded (`_contextLoader` is not called); its size is the activity's (inbound.ts parseActivity,
// RES-2). Unusable: no actor of exactly `uri`, or one remoteActorInput refuses.
export async function readEmbeddedActor(
  uri: string,
  object: Record<string, unknown>,
  context: unknown,
  _contextLoader: DocumentLoader,
): Promise<{ kind: "ok"; input: RemoteActorInput } | { kind: "transient" } | { kind: "unusable" }> {
  const own = object["@context"];
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
  const document = { ...object, "@context": own === undefined ? context : [...list(context), ...list(own)] };
  const read = await readActor(uri, { contextUrl: null, documentUrl: uri, document });
  if (read.kind !== "ok") {
    return read;
  }
  const input = await remoteActorInput(read.actor, read.document);
  return input === null ? { kind: "unusable" } : { kind: "ok", input };
}

// A natural-language value: a plain string or Fedify's LanguageString (a String with a language tag).
function text(value: string | { toString(): string } | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString();
}

// A profile URL: http(s) (HTML-3) and within its stored bound, else none, as an invalid one.
function storedHref(value: string | null): string | null {
  return storedProfileUrl(httpUrl(value)?.href ?? null);
}

// Keys are taken only when embedded: a reference would cost another fetch per actor (RES-6).
const NO_FETCH: DocumentLoader = () => Promise.reject(new Error("not fetched"));

// An icon or image (avatar or header) as Mastodon 4.7 reads it from the document's JSON by spelling
// (ProcessAccountService#image_url_and_description, process_account_service.rb:354-379): the member's first value; an
// object whose type is the string "Image" gives its url's first value (a Link's href) and its description, read by
// remoteDescription (summary, else name) and cut to PROFILE_DESCRIPTION_LIMIT code points (Mastodon cuts at 10,000;
// docs/mastodon-deviations.md); any other object gives its own href and no description; an href is unwrapped once
// more, as Mastodon unwraps it after either branch. A reference (a string) is not fetched (RES-6), so it gives none,
// where Mastodon fetches it. The URL is kept as storedHref keeps it (HTML-3, RES-2): a relative one is none, as
// Mastodon's avatar_remote_url= refuses a URL without a scheme and host. Mastodon assigns `url || ''` and
// `description || ''` on every processing, so a document without them clears the stored ones.
export function profileImage(value: unknown): { url: string | null; description: string } {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  if (!isObject(first)) {
    return { url: null, description: "" };
  }
  let url: unknown = first;
  let description = "";
  if (first.type === "Image") {
    url = Array.isArray(first.url) ? first.url[0] : first.url;
    url = isObject(url) ? url.href : url;
    description = storedProfileDescription(remoteDescription(first));
  }
  url = isObject(url) ? url.href : url;
  return { url: typeof url === "string" ? storedHref(url) : null, description };
}

// A display setting (Mastodon 4.6's showFeatured, showMedia, showRepliesInMedia, read from the document's JSON by
// spelling, process_account_service.rb:258-260) when the document holds a JSON boolean for it; else null, and the
// stored value is kept, as Mastodon keeps it when the key is absent (docs/mastodon-deviations.md: it casts any other
// value, and fails on null).
function displaySetting(document: Record<string, unknown>, key: string): boolean | null {
  const value = document[key];
  return typeof value === "boolean" ? value : null;
}

// The keys of this actor (ID-1): its FEP-521a Multikeys (assertionMethod), then its legacy keys (publicKey), embedded
// in its document, the first of each id kept, as Mastodon 4.7 orders them (ProcessAccountService#public_keys). A key
// is the actor's only if its id has the actor's origin, it names no other owner (a legacy key's owner, a Multikey's
// controller), it is RSA or Ed25519 (what Fedify imports), and its id is among the first MAX_PUBLIC_KEYS ids the actor
// lists in its property (as Fedify parsed them, whatever the document's context), so one store writes at most
// 2 × MAX_PUBLIC_KEYS keys (RES-6). Keys listed by reference are not fetched (RES-6; inbound.ts withVerifiedReference
// takes a legacy one the signature's verification resolved). Stored as PEM-SPKI, whose algorithm is the key type.
export async function ownKeys(actor: Actor, uri: URL): Promise<{ id: string; pem: string }[]> {
  const options = { documentLoader: NO_FETCH, contextLoader: NO_FETCH, suppressError: true };
  const forms = [
    { listed: actor.assertionMethodIds, keys: () => actor.getAssertionMethods(options) },
    { listed: actor.publicKeyIds, keys: () => actor.getPublicKeys(options) },
  ];
  const keys: { id: string; pem: string }[] = [];
  for (const form of forms) {
    const listed = new Set(form.listed.slice(0, MAX_PUBLIC_KEYS).map((id) => id.href));
    try {
      for await (const key of form.keys()) {
        const owner = key instanceof Multikey ? key.controllerId : key.ownerId;
        const id = key.id?.href;
        if (
          id === undefined ||
          !listed.has(id) ||
          keys.some((kept) => kept.id === id) ||
          key.id!.origin !== uri.origin ||
          (owner !== null && owner.href !== uri.href) ||
          key.publicKey === null ||
          !KEY_ALGORITHMS.has(key.publicKey.algorithm.name)
        ) {
          continue;
        }
        keys.push({ id, pem: await exportSpki(key.publicKey) });
      }
    } catch {
      // A key that does not parse ends its form's list.
    }
  }
  return keys;
}

const KEY_ALGORITHMS: ReadonlySet<string> = new Set(["RSASSA-PKCS1-v1_5", "Ed25519"]);

// The longest webfinger value read: `acct:`, a username, `@` and a domain at their bounds.
const CLAIM_LIMIT = 5 + REMOTE_USERNAME_LIMIT + 1 + DOMAIN_BYTES;

// The handle an actor document claims, as Mastodon 4.7 reads it (ProcessAccountService#extract_username_and_domain!):
// its FEP-2c59 `webfinger`, read from the document's JSON by that spelling, when it is a string of at most CLAIM_LIMIT
// UTF-16 code units that, without a leading `acct:`, holds exactly one `@` between a username isRemoteUsername accepts
// and a domain normalizeDomain accepts (normalized); else its preferredUsername (as Fedify parsed it) at the actor id's
// normalized host; else null, and the document is not an actor Kopje stores. Mastodon splits `a@b@c` into a and b, and
// checks the username only after WebFinger; Kopje reads such a value as malformed and falls back. The claim is only
// a candidate: the Store takes a handle once WebFinger confirms it (federation/resolve.ts confirmHandle,
// domain/remote-actors.ts acceptedHandle).
export function claimedHandle(document: unknown, uri: string, preferredUsername: string | null): Handle | null {
  const webfinger =
    typeof document === "object" && document !== null ? (document as { webfinger?: unknown }).webfinger : undefined;
  if (typeof webfinger === "string" && webfinger.length <= CLAIM_LIMIT) {
    const parts = webfinger.replace(/^acct:/, "").split("@");
    const domain = parts.length === 2 ? normalizeDomain(parts[1]!) : null;
    if (domain !== null && isRemoteUsername(parts[0]!)) {
      return { username: parts[0]!, domain };
    }
  }
  const host = normalizeDomain(hostDomain(uri));
  return preferredUsername !== null && isRemoteUsername(preferredUsername) && host !== null
    ? { username: preferredUsername, domain: host }
    : null;
}

// Object#blank? of a member's JSON value (ActiveSupport): missing, null, false, a string of whitespace alone
// (railsBlank), an empty array or an empty object.
function blank(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    (typeof value === "string" && railsBlank(value)) ||
    (Array.isArray(value) && value.length === 0) ||
    (isObject(value) && Object.keys(value).length === 0)
  );
}

// Whether the document's own `inbox` member is blank as Mastodon 4.7 reads it (`json['inbox'].blank?`,
// ProcessAccountService#call, process_account_service.rb:24). A value that is not blank but no inbox URL is not
// refused here (Mastodon stores no inbox for it, valid_collection_uri).
function blankInbox(document: unknown): boolean {
  return blank(isObject(document) ? document.inbox : undefined);
}

// The profile URL an actor document's `url` member offers, as Mastodon 4.7.5 chooses it (ProcessAccountService#url,
// process_account_service.rb:454-465, through JsonLdHelper#url_to_href(value, 'text/html'), json_ld_helper.rb:46-61):
// an object is read as an array of it; an array whose first value is a string gives that string alone, any other
// array the value htmlLink finds; an object gives its href. That one candidate is the URL only when it is a string
// with a literal `http://` or `https://` prefix (unsupported_uri_scheme?, :95-97) whose host is the actor id's,
// whatever the scheme and port (mismatching_origin?, process_account_service.rb:475-480), and within storedHref's
// bound (HTML-3, RES-2); else none, and no later candidate is tried. A blank member (Mastodon's early return) gives
// none by these rules. A presenter then shows the actor id, as Mastodon stores `url || @uri` (:228). Hosts are compared
// as the URL parser reads them, where Mastodon compares Addressable's raw host ASCII case-insensitively, and a value on
// which Mastodon raises (a member neither a string, a Link nor an array of them; a href neither a string nor null) is
// none (docs/mastodon-deviations.md; test/fixtures/profile-url/urls.json holds Mastodon's answer for each form).
export function profileUrl(value: unknown, actorId: URL): string | null {
  const list = isObject(value) ? [value] : value;
  const chosen = Array.isArray(list) ? (typeof list[0] === "string" ? list[0] : htmlLink(list)) : list;
  const href = isObject(chosen) ? chosen.href : chosen;
  if (typeof href !== "string" || !(href.startsWith("http://") || href.startsWith("https://"))) {
    return null;
  }
  const url = httpUrl(href);
  return url !== null && url.hostname === actorId.hostname ? storedProfileUrl(url.href) : null;
}

// url_to_href's `find` with 'text/html' preferred: the first value that is an object whose mimeType is blank or
// exactly `text/html` (mediaType is not read), or a string, which Ruby's String#[] reads as a Link without a mimeType
// unless it holds the text `mimeType`. undefined when there is none, or at a value before it that is neither, on which
// Mastodon raises.
export function htmlLink(list: readonly unknown[]): unknown {
  for (const link of list) {
    if (typeof link === "string") {
      if (!link.includes("mimeType")) {
        return link;
      }
    } else if (isObject(link)) {
      if (blank(link.mimeType) || link.mimeType === "text/html") {
        return link;
      }
    } else {
      return undefined;
    }
  }
  return undefined;
}

// The actor's shared inbox as Mastodon 4.7.5 reads it (process_account_service.rb:225): `endpoints.sharedInbox` when
// `endpoints` is an object (not an array, not null), else the document's own `sharedInbox`, unwrapped as
// valid_collection_uri unwraps it (collection-requests.ts collectionValue). It is kept only when Kopje POSTs where
// Mastodon POSTs (sharedInboxSpelling), as the URL parser writes it, within INBOX_URL_LIMIT; else it is none and the
// personal inbox is used, never a guessed one (docs/mastodon-deviations.md).
function sharedInboxUri(document: Record<string, unknown>): string | null {
  const member = isObject(document.endpoints) ? document.endpoints.sharedInbox : document.sharedInbox;
  const value = collectionValue(member);
  return value !== null && sharedInboxSpelling(value) ? boundedHref(value, INBOX_URL_LIMIT) : null;
}

// RFC 3986's pchar literals: unreserved, sub-delims, ":" and "@".
const PCHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;
// A scheme, an authority of host and port, and a path; nothing else (no userinfo, query or fragment). Each part's
// pattern is anchored by the next part's first character, so it matches in linear time.
const SPELLING = /^https?:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)(?::([0-9]*))?((?:\/[^/]*)*)$/;

// Whether `value` is a spelling on which Mastodon's delivery URL (Request#initialize, request.rb:97: Addressable
// 2.9.2's `parse(url).normalize`, :212-214, a query aside) and the URL parser's href are the same URL. Each rule
// removes a class of spellings on which they differ or are not shown alike (test/fixtures/shared-inbox/spellings.json,
// captured by its capture.rb): the scheme lower-case with `//`; the host of ASCII letters, digits and hyphens in
// labels, none empty (a trailing dot), the last beginning with a letter (no IP address, nothing the URL parser reads as
// one); no userinfo; a port of digits whose value is 1 to 65535 (empty and leading zeros are written alike); a path of
// pchar literals and `%HH` escapes, no segment `.` or `..`, each escape upper-case, below %80 and not of a pchar literal
// (neither side decodes, re-cases or re-encodes it); no query or fragment.
function sharedInboxSpelling(value: string): boolean {
  const parts = SPELLING.exec(value);
  if (parts === null) {
    return false;
  }
  const [, host = "", port = "", path = ""] = parts;
  if (!/^[A-Za-z]/.test(host.slice(host.lastIndexOf(".") + 1))) {
    return false;
  }
  if (port !== "" && !(Number(port) >= 1 && Number(port) <= 65535)) {
    return false;
  }
  return path
    .split("/")
    .slice(1)
    .every((segment) => segment !== "." && segment !== ".." && pcharSegment(segment));
}

function pcharSegment(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== "%") {
      if (!PCHAR.test(segment[i]!)) {
        return false;
      }
      continue;
    }
    const escape = segment.slice(i + 1, i + 3);
    if (!/^[0-7][0-9A-F]$/.test(escape) || PCHAR.test(String.fromCharCode(Number.parseInt(escape, 16)))) {
      return false;
    }
    i += 2;
  }
  return true;
}

// The columns of a remote account (null if the document cannot be one). Display names are plain text; the bio is
// sanitized HTML (HTML-1); URLs are http(s) or null (HTML-3). Misskey's extensions (_misskey_summary, isCat, ...) are
// not interpreted; they stay in raw with the rest of the document. confirmed is left null: the Worker's path that
// stores the document confirms the claim (federation/resolve.ts confirmedInput). A document whose inbox is blank is
// none, fetched or embedded, as Mastodon raises before it touches the account (blankInbox): nothing of it is stored.
export async function remoteActorInput(actor: Actor, document: unknown): Promise<RemoteActorInput | null> {
  const uri = actor.id;
  if (uri === null || !isStorableActorId(uri.href) || blankInbox(document)) {
    return null;
  }
  const claim = claimedHandle(document, uri.href, text(actor.preferredUsername));
  if (claim === null) {
    return null;
  }
  // By Kopje's policy, an over-long inbox makes the actor unusable (projectedInbox, which actorProjection reads the
  // same member with); an over-long shared inbox is none (sharedInboxUri), so its personal inbox is used.
  if (projectedInbox(isObject(document) ? document.inbox : undefined).overLong) {
    return null;
  }
  const inboxUrl = httpUrl(actor.inboxId?.href ?? null)?.href ?? null;
  const json = isObject(document) ? document : {};
  const avatar = profileImage(json.icon);
  const header = profileImage(json.image);
  return {
    uri: uri.href,
    claim,
    confirmed: null,
    actorType: getActorTypeName(actor),
    displayName: storedDisplayName(text(actor.name) ?? ""),
    note: sanitizeRemoteBio(storedText(text(actor.summary) ?? "")),
    url: profileUrl(json.url, uri),
    avatarUrl: avatar.url,
    headerUrl: header.url,
    avatarDescription: avatar.description,
    headerDescription: header.description,
    showFeatured: displaySetting(json, "showFeatured"),
    showMedia: displaySetting(json, "showMedia"),
    showRepliesInMedia: displaySetting(json, "showRepliesInMedia"),
    // Read by spelling, as Mastodon casts `@json[name] || false` for a boolean column
    // (process_account_service.rb:252-256, rails-boolean.ts): null for "", which the Store reads as RemoteActorInput
    // says.
    locked: railsBoolean(json.manuallyApprovesFollowers ?? false),
    discoverable: railsBoolean(json.discoverable ?? false),
    indexable: railsBoolean(json.indexable ?? false),
    inboxUrl,
    sharedInboxUrl: sharedInboxUri(json),
    keys: await ownKeys(actor, uri),
    // Read by spelling, as Mastodon casts it (json-shapes.ts railsTime); the Store creates the account now when it is
    // none (remote-actors.ts).
    published: railsTime(json.published),
    // The document's own tag, as ProcessAccountService#process_tags reads @json['tag'].
    emojiTags: emojiCandidates(
      typeof document === "object" && document !== null ? (document as { tag?: unknown }).tag : null,
    ),
    raw: JSON.stringify(document),
    featurePolicy: featurePolicyOf(json),
  };
}

// ProcessAccountService#feature_approval_policy's input (process_account_service.rb:581-583): the document's
// interactionPolicy.canFeature as ActivityPub::Parser::InteractionPolicyParser reads each of its halves, Ruby's
// Array(automaticApproval) and Array(manualApproval), every entry read as remote-status.ts policyHalf reads it (an
// object's members are its pairs, each an entry that is not a string; an empty object none). null when
// canFeature is absent or is no object: Mastodon stores 0 for a blank one (`@json.blank?`, an empty object included,
// which reads as two empty halves here) and fails the account's processing on a value it cannot dig into; Kopje stores
// 0 (no one may feature the account). The Store turns the halves into the bitmap with the account's collections
// (remote-actors.ts remoteFeaturePolicy).
function featurePolicyOf(json: Record<string, unknown>): RemoteFeaturePolicyInput | null {
  const policy = isObject(json.interactionPolicy) ? json.interactionPolicy.canFeature : undefined;
  if (!isObject(policy)) {
    return null;
  }
  const half = (value: unknown): (string | null)[] => {
    const entries =
      value === undefined || value === null
        ? []
        : Array.isArray(value)
          ? value
          : isObject(value)
            ? Object.keys(value).length === 0
              ? []
              : [null]
            : [value];
    return policyHalf(entries);
  };
  return { automatic: half(policy.automaticApproval), manual: half(policy.manualApproval) };
}

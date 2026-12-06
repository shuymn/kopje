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

// Remote actors as Kopje stores them: NET-1, ID-8, ID-2, reduced to bounded, safe columns.

// RES-6: an actor id or inbox URL bounds a delivery target. The cap is Kopje's own interoperability policy: Mastodon
// sets no limit, and Misskey stores inbox URLs in 512-character columns. A serialized URL is ASCII.
export const INBOX_URL_LIMIT = 2048;
export { ACTOR_URI_LIMIT };

export type FetchedActor =
  | { kind: "ok"; actor: Actor; input: RemoteActorInput | null }
  | { kind: "transient" }
  // url: the URL that answered, after same-origin redirects; only a 410 at the actor URI itself starts a deletion.
  | { kind: "gone"; status: 404 | 410; url: string }
  | { kind: "unusable" };

// lookupObject is handed the loaded document, so it never falls back to its own WebFinger lookup, which would fetch
// outside the safe loader.
export async function fetchActor(
  uri: string,
  loader: DocumentLoader,
  _contextLoader: DocumentLoader,
): Promise<FetchedActor> {
  const loaded = await loadActor(uri, loader);
  return loaded.kind === "ok"
    ? { kind: "ok", actor: loaded.actor, input: await remoteActorInput(loaded.actor, loaded.document) }
    : loaded;
}

type ReadActor = { kind: "ok"; actor: Actor; document: unknown } | { kind: "transient" } | { kind: "unusable" };

export async function loadActor(
  uri: string,
  loader: DocumentLoader,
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

// The members of an actor or key document Fedify is handed (actorProjection), by literal spelling. Every member outside
// this inventory is read from the document's JSON by spelling or not at all (test-node/actor-members.test.ts).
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

// No scoped context and no base, so no relative IRI is resolved (RES-2).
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

// Mastodon's ProcessAccountService::MAX_PUBLIC_KEYS (v4.7.5): that many entries of each key property, references and
// nulls counted.
export const MAX_PUBLIC_KEYS = 10;
// Mastodon's ALSO_KNOWN_AS_HARD_LIMIT (v4.7.5).
export const MAX_ALIASES = 256;
// RES-2 (docs/mastodon-deviations.md): an RSA-16384 PEM is about 2,900, an RSA-11776 Multikey 2,033 digits.
export const KEY_PEM_CHARS = 8192;
export const KEY_MULTIBASE_CHARS = 2048;

export type KeyImporters = {
  pem: (material: string) => Promise<unknown>;
  multibase: (material: string) => Promise<unknown>;
};
const FEDIFY_IMPORTERS: KeyImporters = { pem: importPem, multibase: importMultibaseKey };

// docs/mastodon-deviations.md.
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

function typeOf(value: unknown, kinds: ReadonlyMap<string, string>): string | undefined {
  for (const type of Array.isArray(value) ? value : [value]) {
    if (typeof type === "string" && kinds.has(type)) {
      return kinds.get(type);
    }
  }
  return undefined;
}

const absent = (value: unknown): boolean => value === undefined || value === null;

// A relative one can match no key id or actor.
function iri(value: unknown): string | undefined {
  return typeof value === "string" &&
    (value.startsWith("https://") || value.startsWith("http://")) &&
    URL.canParse(value)
    ? value
    : undefined;
}

// Mastodon's value_or_id.
const valueOrId = (value: unknown): unknown => (isObject(value) ? value.id : value);

// Mastodon's equals_or_includes?.
function includes(context: unknown, url: string): boolean {
  return Array.isArray(context) ? context.includes(url) : context === url;
}

// Whether Addressable 2.9.2, which Mastodon's valid_collection_uri parses with, reads a non-empty valid host
// (Addressable::URI.parse and #validate, uri.rb). `https:///a.example/inbox`, `https://\a.example/inbox` and
// `https://a.\texample/inbox` name no host there, where the URL parser would read `a.example`.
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
    !/[<>{}/\\?#@"\p{White_Space}]/u.test(host) &&
    (literal === null || /^[A-Za-z0-9\-._~!$&'()*+,;=:]*$/.test(literal[1]!))
  );
}

// Mastodon 4.7.5's valid_collection_uri (process_account_service.rb:235-243). `overLong` makes the actor unusable, by
// Kopje's policy, since nothing could be delivered to it; any other non-inbox is stored as none, as Mastodon stores ''.
function projectedInbox(value: unknown): { href: string | undefined; overLong: boolean } {
  const url = iri(valueOrId(Array.isArray(value) ? value[0] : value));
  if (url === undefined || !addressableHost(url)) {
    return { href: undefined, overLong: false };
  }
  const href = new URL(url).href;
  return href.length <= INBOX_URL_LIMIT ? { href, overLong: false } : { href: undefined, overLong: true };
}

const REFUSED = Symbol("refused");

// Mastodon's `(@json[name] || '')`; an array is read as Fedify reads it (docs/mastodon-deviations.md); REFUSED where
// Mastodon's save fails on a Hash.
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

// Checked before `importer` runs.
async function material(
  value: unknown,
  limit: number,
  importer: (material: string) => Promise<unknown>,
): Promise<string | undefined> {
  if (typeof value !== "string" || value.length > limit) {
    return undefined;
  }
  try {
    await importer(value);
    return value;
  } catch {
    return undefined;
  }
}

type Projected = Record<string, unknown>;

// Mastodon's legacy_public_keys (process_account_service.rb:386-396).
async function legacyEntry(entry: unknown, actor: string, importers: KeyImporters): Promise<unknown> {
  if (typeof entry === "string") {
    return iri(entry);
  }
  if (!isObject(entry) || entry.owner !== actor) {
    return undefined;
  }
  const id = iri(entry.id);
  const pem = id === undefined ? undefined : await material(entry.publicKeyPem, KEY_PEM_CHARS, importers.pem);
  return pem === undefined ? undefined : { id, type: "Key", owner: actor, publicKeyPem: pem };
}

// Mastodon's fep_521a_public_keys (process_account_service.rb:419-427).
async function multikeyEntry(entry: unknown, actor: string, importers: KeyImporters): Promise<unknown> {
  if (typeof entry === "string") {
    return iri(entry);
  }
  if (!isObject(entry) || typeOf(entry.type, MULTIKEY_TYPES) === undefined || entry.controller !== actor) {
    return undefined;
  }
  const id = iri(entry.id);
  const multibase =
    id === undefined ? undefined : await material(entry.publicKeyMultibase, KEY_MULTIBASE_CHARS, importers.multibase);
  return multibase === undefined
    ? undefined
    : { id, type: "Multikey", controller: actor, publicKeyMultibase: multibase };
}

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

function defined(members: Projected): Projected {
  return Object.fromEntries(
    Object.entries(members).filter(([key, value]) => value !== undefined && Object.hasOwn(FEDIFY_MEMBERS, key)),
  );
}

// The only form of an actor or key document Fedify is handed (RES-2, ID-1): each member of FEDIFY_MEMBERS by its
// literal spelling, as Mastodon 4.7.5 reads it, under ACTOR_VIEW_CONTEXT; no context the document supplies is applied.
// {} (no id: Fedify reads nothing) for any other document. A document typed Multikey without a legacy key type gives {}
// (Fedify's HTTP key lookup asks for a CryptographicKey); a key document is admitted as Mastodon's
// FetchRemoteKeyService admits one. Key material's length is checked before it is imported, and the document is never
// changed or shared.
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
      // The handle is then read from `webfinger` (claimedHandle).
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
  const pem =
    id === undefined || owner === undefined
      ? undefined
      : await material(document.publicKeyPem, KEY_PEM_CHARS, importers.pem);
  return pem === undefined ? {} : { "@context": ACTOR_VIEW_CONTEXT, id, type: "Key", owner, publicKeyPem: pem };
}

// No fetch, no shared cache.
export const preloadedContextLoader: DocumentLoader = (url) => {
  const document = preloadedContexts[url];
  return document === undefined
    ? Promise.reject(new RefusedFetchError(new URL(url), "Not a preloaded JSON-LD context"))
    : Promise.resolve({ document, documentUrl: url, contextUrl: null });
};

// Observed by the tests that hold each path's answer to the projection (test/actor-witness.ts); null outside them.
export type HandOffPath = "readActor" | "actorViewLoader" | "authorProof";
export const fedifyHandOff: {
  observe: ((path: HandOffPath, url: string, answer: RemoteDocument) => void) | null;
} = { observe: null };
export function handOff(path: HandOffPath, url: string, answer: RemoteDocument): RemoteDocument {
  fedifyHandOff.observe?.(path, url, answer);
  return answer;
}

// Where Fedify loads documents itself (inbound.ts verifyHttpSignature).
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

// lookupObject asks its loader only for the URI it was given (without verifyPortableObject it takes no portable path)
// and never falls back to its own WebFinger lookup, which would fetch outside the safe loader.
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

// ID-1. Served with the activity's @context before its own, as JSON-LD nests the object in the activity and Mastodon
// reads it under the activity's compacted context. Nothing is fetched; RES-2 holds through the activity's size.
export async function readEmbeddedActor(
  uri: string,
  object: Record<string, unknown>,
  context: unknown,
): Promise<{ kind: "ok"; input: RemoteActorInput } | { kind: "unusable" }> {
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

function text(value: string | { toString(): string } | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString();
}

// HTML-3.
function storedHref(value: string | null): string | null {
  return storedProfileUrl(httpUrl(value)?.href ?? null);
}

// RES-6: a reference would cost another fetch per actor.
const NO_FETCH: DocumentLoader = () => Promise.reject(new Error("not fetched"));

// Mastodon 4.7's ProcessAccountService#image_url_and_description (process_account_service.rb:354-379). A reference is
// not fetched (RES-6), where Mastodon fetches it (docs/mastodon-deviations.md). Mastodon assigns `url || ''` and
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

// Mastodon 4.6 (process_account_service.rb:258-260); a non-boolean keeps the stored value
// (docs/mastodon-deviations.md).
function displaySetting(document: Record<string, unknown>, key: string): boolean | null {
  const value = document[key];
  return typeof value === "boolean" ? value : null;
}

// ID-1, RES-6: as Mastodon 4.7 orders them (ProcessAccountService#public_keys), a key only on the actor's origin,
// naming no other owner, RSA or Ed25519, among the first MAX_PUBLIC_KEYS ids. Keys listed by reference are not fetched.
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

// `acct:`, a username, `@` and a domain at their bounds.
const CLAIM_LIMIT = 5 + REMOTE_USERNAME_LIMIT + 1 + DOMAIN_BYTES;

// Mastodon 4.7's ProcessAccountService#extract_username_and_domain!: FEP-2c59 `webfinger`, else preferredUsername at
// the actor id's host. Mastodon splits `a@b@c` into a and b; Kopje reads it as malformed and falls back. Only a
// candidate: the Store takes a handle once WebFinger confirms it.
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

// ActiveSupport's Object#blank?.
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

// `json['inbox'].blank?` (process_account_service.rb:24).
function blankInbox(document: unknown): boolean {
  return blank(isObject(document) ? document.inbox : undefined);
}

// Mastodon 4.7.5's ProcessAccountService#url (process_account_service.rb:454-465, JsonLdHelper#url_to_href,
// json_ld_helper.rb:46-61), its host the actor id's (mismatching_origin?, :475-480); HTML-3, RES-2. Hosts are compared
// as the URL parser reads them, and a value on which Mastodon raises is none (docs/mastodon-deviations.md).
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

// url_to_href's `find` with 'text/html' preferred; a string is read as Ruby's String#[] reads it.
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

// Mastodon 4.7.5 (process_account_service.rb:225). Kept only when Kopje POSTs where Mastodon POSTs
// (sharedInboxSpelling); else the personal inbox is used, never a guessed one (docs/mastodon-deviations.md).
function sharedInboxUri(document: Record<string, unknown>): string | null {
  const member = isObject(document.endpoints) ? document.endpoints.sharedInbox : document.sharedInbox;
  const value = collectionValue(member);
  return value !== null && sharedInboxSpelling(value) ? boundedHref(value, INBOX_URL_LIMIT) : null;
}

// RFC 3986's pchar literals.
const PCHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]$/;
// Each part's pattern is anchored by the next part's first character, so it matches in linear time.
const SPELLING = /^https?:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)(?::([0-9]*))?((?:\/[^/]*)*)$/;

// Whether Mastodon's delivery URL (Request#initialize, request.rb:97: Addressable 2.9.2's `parse(url).normalize`) and
// the URL parser's href are the same URL; each rule removes a class of spellings on which they differ.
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

// HTML-1, HTML-3. confirmed is left null: the path that stores the document confirms the claim. A blank inbox gives
// none, as Mastodon raises before it touches the account.
export async function remoteActorInput(actor: Actor, document: unknown): Promise<RemoteActorInput | null> {
  const uri = actor.id;
  if (uri === null || !isStorableActorId(uri.href) || blankInbox(document)) {
    return null;
  }
  const claim = claimedHandle(document, uri.href, text(actor.preferredUsername));
  if (claim === null) {
    return null;
  }
  // By Kopje's policy an over-long inbox makes the actor unusable; an over-long shared inbox is none.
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
    // `@json[name] || false` for a boolean column (process_account_service.rb:252-256).
    locked: railsBoolean(json.manuallyApprovesFollowers ?? false),
    discoverable: railsBoolean(json.discoverable ?? false),
    indexable: railsBoolean(json.indexable ?? false),
    inboxUrl,
    sharedInboxUrl: sharedInboxUri(json),
    keys: await ownKeys(actor, uri),
    published: railsTime(json.published),
    // ProcessAccountService#process_tags.
    emojiTags: emojiCandidates(
      typeof document === "object" && document !== null ? (document as { tag?: unknown }).tag : null,
    ),
    raw: JSON.stringify(document),
    featurePolicy: featurePolicyOf(json),
  };
}

// ProcessAccountService#feature_approval_policy (process_account_service.rb:581-583). null when canFeature is absent or
// no object, where Mastodon fails on a value it cannot dig into; Kopje stores 0 (no one may feature the account).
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

import { preloadedContexts } from "@fedify/fedify";
import jsonld from "jsonld/dist/jsonld.esm.js";

import { collectionHref } from "../domain/collection-requests";
import { railsBoolean } from "../platform/rails-boolean";
import { FEDIFY_CONTEXT_TERMS } from "./fedify-context";
import { isObject, typeIs } from "./json-shapes";
import { MASTODON_CONTEXT_TERMS, MASTODON_NAMED_CONTEXTS, MASTODON_OLM_TERMS } from "./mastodon-context";
import { ACTOR_TYPES, idOf } from "./remote-status";

// ID-1, VIS-1: an LD-signed activity is read as received, where Mastodon 4.7 reads it as its compaction under
// full_context patched toward the body as received (process_activity_service.rb:23-38 and 66-72,
// JsonLdHelper#patch_for_forwarding!; docs/mastodon-deviations.md, "Reading inbound activities"). So that nothing Kopje
// reads takes another meaning there, such a body is read only when (ldSignedReading, ldSignedBodyReadable):
//   1. its @context is the ActivityStreams URL, or an array of it, of URLs of SIGNED_CONTEXT_URLS in their positions,
//      and of objects of plain definitions (2);
//   2. each inline definition names a plain name with a plain IRI definition, an ActivityStreams term only as
//      ActivityStreams defines it;
//   3. every key but the top-level @context, signature and proof is a plain name;
//   4. no node gives Ruby's json-ld types it cannot sort or a @set it cannot read (typesSortable), which raise an error
//      Mastodon does not rescue, so that its job applies nothing;
//   5. it holds only what real senders write (senderShaped). Checked first: the primary guard against forms where
//      Ruby's json-ld and jsonld.js part, rule (4) and comparableProof a second layer under it.
// The rules do not make the readings equal: Kopje renames types (mastodonCompacts) and members (namedAsCompacted) as
// the compaction would, and the remaining differences are listed by form in the deviations page. No JSON-LD processing
// runs but jsonld.js's expansion of a proof (proofExpandsToSomething) and one compaction (compactedPastLimits).

type Json = Record<string, unknown>;

const AS = "https://www.w3.org/ns/activitystreams";

function definitionsOf(url: string): Json {
  const document = preloadedContexts[url] as { "@context"?: unknown } | undefined;
  const context = document?.["@context"];
  if (!isObject(context)) {
    throw new Error(`no preloaded context object: ${url}`);
  }
  return context;
}

function isName(key: string): boolean {
  return key !== "" && !key.startsWith("@") && !key.includes(":");
}

const ABSOLUTE_IRI = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
// JSON-LD 1.1 uses a term as a prefix only when its definition is a string IRI ending with one of these.
const GEN_DELIM = /[:/?#[\]@]$/;

type Prefixes = ReadonlyMap<string, string>;

function expand(value: string, prefix: (name: string) => string | undefined): string | null {
  if (ABSOLUTE_IRI.test(value)) {
    return value;
  }
  const colon = value.indexOf(":");
  // "_:" names a blank node whatever the context defines.
  if (colon <= 0 || value.startsWith("_:")) {
    return null;
  }
  const namespace = prefix(value.slice(0, colon));
  return namespace === undefined ? null : namespace + value.slice(colon + 1);
}

function applyPrefixes(definitions: Json, active: Map<string, string>): void {
  for (const [name, value] of Object.entries(definitions)) {
    if (typeof value === "string" && ABSOLUTE_IRI.test(value) && GEN_DELIM.test(value)) {
      active.set(name, value);
    } else {
      active.delete(name);
    }
  }
}

const AS_DEFINITIONS = definitionsOf(AS);
const AS_PREFIXES = new Map<string, string>();
applyPrefixes(AS_DEFINITIONS, AS_PREFIXES);

function iriOf(definition: unknown, prefixes: Prefixes): string {
  const value = typeof definition === "string" ? definition : isObject(definition) ? definition["@id"] : undefined;
  const iri =
    typeof value === "string" ? (value.startsWith("@") ? value : expand(value, (p) => prefixes.get(p))) : null;
  if (iri === null) {
    throw new Error(`no IRI for ${JSON.stringify(definition)}`);
  }
  return iri;
}

// Each ActivityStreams term and each name of Mastodon's extension object but its namespace prefixes, with the IRI
// full_context gives it.
const MASTODON_PREFIXES = new Set(["toot", "schema", "ostatus", "gts"]);

function vocabulary(): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [name, definition] of Object.entries(AS_DEFINITIONS)) {
    if (isName(name)) {
      names.set(name, iriOf(definition, AS_PREFIXES));
    }
  }
  const prefixes = new Map(AS_PREFIXES);
  for (const name of MASTODON_PREFIXES) {
    prefixes.set(name, MASTODON_CONTEXT_TERMS[name]![0] as string);
  }
  for (const [name, definitions] of Object.entries(MASTODON_CONTEXT_TERMS)) {
    if (!MASTODON_PREFIXES.has(name)) {
      const iri = iriOf(definitions[0], prefixes);
      if (names.has(name) && names.get(name) !== iri) {
        throw new Error(`${name} has two IRIs`);
      }
      names.set(name, iri);
    }
  }
  return names;
}

export const ACTIVITY_VOCABULARY = vocabulary();
const VOCABULARY_IRIS: ReadonlySet<string> = new Set(ACTIVITY_VOCABULARY.values());

// IRI Compaction with no value, then Term Selection. No two such names share an IRI. Mastodon's extension object comes
// last in full_context, so its definition holds.
function typeNames(): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [name, iri] of ACTIVITY_VOCABULARY) {
    const definition = MASTODON_CONTEXT_TERMS[name]?.at(-1) ?? AS_DEFINITIONS[name];
    const { "@container": container, "@type": type, "@language": language } = isObject(definition) ? definition : {};
    const written = type === undefined ? language === undefined : type === "@id";
    if (!iri.startsWith("@") && (container === undefined || container === "@set") && written) {
      names.set(iri, name);
    }
  }
  return names;
}

const TYPE_NAMES = typeNames();

// identity/v1 gives five ActivityStreams terms other IRIs, which ActivityStreams then gives back. Not schema.org (it
// sets @vocab and gives PropertyValue and value other IRIs) nor join-lemmy.org (its expires aliases as:endTime).
export const SIGNED_CONTEXT_URLS: ReadonlyMap<string, "anywhere" | "before-activitystreams"> = new Map([
  ["https://w3id.org/security/v1", "anywhere"],
  ["https://w3id.org/security/data-integrity/v1", "anywhere"],
  ["https://w3id.org/security/data-integrity/v2", "anywhere"],
  ["https://www.w3.org/ns/did/v1", "anywhere"],
  ["https://w3id.org/security/multikey/v1", "anywhere"],
  ["https://www.w3.org/ns/cid/v1", "anywhere"],
  ["https://purl.archive.org/socialweb/webfinger", "anywhere"],
  ["https://gotosocial.org/ns", "anywhere"],
  ["https://w3id.org/fep/22cd", "anywhere"],
  ["https://w3id.org/fep/5711", "anywhere"],
  ["https://w3id.org/fep/ef61", "anywhere"],
  ["https://w3id.org/fep/7aa9", "anywhere"],
  ["https://w3id.org/fep/6757", "anywhere"],
  ["http://joinmastodon.org/ns", "anywhere"],
  ["https://purl.archive.org/miscellany", "anywhere"],
  ["https://w3id.org/identity/v1", "before-activitystreams"],
]);

const URL_DEFINITIONS = new Map([...SIGNED_CONTEXT_URLS.keys(), AS].map((url) => [url, definitionsOf(url)]));

const DEFINITION_KEYS = new Set(["@id", "@type", "@container"]);
const CONTAINERS = new Set(["@set", "@list"]);

function sameDefinition(a: unknown, b: unknown): boolean {
  if (typeof a === "string" || typeof b === "string") {
    return a === b;
  }
  if (!isObject(a) || !isObject(b)) {
    return false;
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function definitionIri(definition: unknown, prefix: (name: string) => string | undefined): string | null {
  if (typeof definition === "string") {
    return expand(definition, prefix);
  }
  if (!isObject(definition) || !Object.keys(definition).every((key) => DEFINITION_KEYS.has(key))) {
    return null;
  }
  const { "@id": id, "@type": type, "@container": container } = definition;
  if (type !== undefined && type !== "@id" && (typeof type !== "string" || expand(type, prefix) === null)) {
    return null;
  }
  if (container !== undefined && (typeof container !== "string" || !CONTAINERS.has(container))) {
    return null;
  }
  return typeof id === "string" ? expand(id, prefix) : null;
}

// What a definition makes a name mean to a compaction (namedAsCompacted); two definitions that mean the same have equal
// keys. `contained`: it has a container, @set included, so that the compaction writes no value of it alone.
type Meaning = {
  iri: string | null;
  coercion: string | null;
  key: string;
  containers: readonly string[];
  contained: boolean;
  typeName: boolean;
  scoped: ReadonlyMap<string, Meaning>;
};

const SELECTION_NEUTRAL = new Set(["@context", "@prefix", "@nest"]);

function meaningOf(definition: unknown, prefix: (name: string) => string | undefined): Meaning {
  const resolve = (value: unknown) =>
    typeof value === "string" && !value.startsWith("@") ? expand(value, prefix) : (value ?? null);
  const object = typeof definition === "string" ? { "@id": definition } : isObject(definition) ? definition : {};
  const { "@id": id, "@type": type, "@container": container, "@protected": _, ...rest } = object;
  const containers = (Array.isArray(container) ? container : [container])
    .filter((c) => c !== undefined && c !== "@set")
    .map(String);
  const iri = resolve(id);
  const coercion = resolve(type);
  const context = rest["@context"];
  return {
    iri: typeof iri === "string" ? iri : null,
    coercion: typeof coercion === "string" ? coercion : null,
    key: JSON.stringify([iri, coercion, containers.toSorted((a, b) => a.localeCompare(b)), rest]),
    containers,
    contained: container !== undefined,
    typeName:
      containers.length === 0 &&
      (coercion === null || coercion === "@id") &&
      Object.keys(rest).every((key) => SELECTION_NEUTRAL.has(key)),
    scoped: isObject(context) ? meaningsOf(context, prefix) : new Map(),
  };
}

function meaningsOf(definitions: Json, outer: (name: string) => string | undefined): Map<string, Meaning> {
  const own = new Map<string, string>();
  applyPrefixes(definitions, own);
  const prefix = (name: string) => (Object.hasOwn(definitions, name) ? own.get(name) : outer(name));
  const names = Object.entries(definitions).filter(([name]) => isName(name));
  return new Map(names.map(([name, definition]) => [name, meaningOf(definition, prefix)]));
}

const URL_MEANINGS = new Map(
  [...URL_DEFINITIONS].map(([url, definitions]) => [url, meaningsOf(definitions, (name) => AS_PREFIXES.get(name))]),
);

// Rules (1) and (2); null when the context is not one the body is read under.
function readContext(
  context: unknown,
): { iris: Map<string, string>; prefixes: Prefixes; meanings: ReadonlyMap<string, Meaning> } | null {
  const entries = Array.isArray(context) ? context : [context];
  const lastActivityStreams = entries.lastIndexOf(AS);
  if (lastActivityStreams < 0) {
    return null;
  }
  const active = new Map<string, string>();
  const iris = new Map<string, string>();
  const meanings = new Map<string, Meaning>();
  for (const [index, entry] of entries.entries()) {
    if (typeof entry === "string") {
      const position = entry === AS ? "anywhere" : SIGNED_CONTEXT_URLS.get(entry);
      if (position === undefined || (position === "before-activitystreams" && index > lastActivityStreams)) {
        return null;
      }
      applyPrefixes(URL_DEFINITIONS.get(entry)!, active);
      for (const [name, meaning] of URL_MEANINGS.get(entry)!) {
        meanings.set(name, meaning);
      }
      continue;
    }
    if (!isObject(entry)) {
      return null;
    }
    // A compact IRI here resolves over the object's own definition of its prefix, or else the active one.
    const own = new Map<string, string>();
    applyPrefixes(entry, own);
    const prefix = (name: string) => (Object.hasOwn(entry, name) ? own.get(name) : active.get(name));
    for (const [name, definition] of Object.entries(entry)) {
      if (!isName(name)) {
        return null;
      }
      meanings.set(name, meaningOf(definition, prefix));
      if (Object.hasOwn(AS_DEFINITIONS, name)) {
        if (!sameDefinition(definition, AS_DEFINITIONS[name])) {
          return null;
        }
        iris.set(name, ACTIVITY_VOCABULARY.get(name)!);
        continue;
      }
      const iri = definitionIri(definition, prefix);
      const term = ACTIVITY_VOCABULARY.get(name);
      if (iri === null || (term === undefined ? VOCABULARY_IRIS.has(iri) : iri !== term)) {
        return null;
      }
      iris.set(name, iri);
    }
    applyPrefixes(entry, active);
  }
  return { iris, prefixes: active, meanings };
}

export function inlineDefinitionIris(context: unknown): Map<string, string> | null {
  return readContext(context)?.iris ?? null;
}

// Rule (3). Mastodon leaves the signature out of the compaction and compacts a proof as any member, so mastodonCompacts
// renames no type in a body with a proof but a retraction's whose proof holds plain names only.
function bodyKeysReadable(json: Json): boolean {
  return namedThroughout([Object.fromEntries(Object.entries(json).filter(([key]) => !AS_RECEIVED.has(key)))]);
}

function namedThroughout(values: unknown[]): boolean {
  const pending = [...values];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...(value as unknown[]));
    } else if (isObject(value)) {
      for (const [key, member] of Object.entries(value)) {
        if (!isName(key)) {
          return false;
        }
        pending.push(member);
      }
    }
  }
  return true;
}

// Mastodon reads an LD-signed body as received wherever it gives up the compaction (process_activity_service.rb:23-38):
// when check_jsonld_limits! (json_ld_helper.rb:132-152) refuses it before or after, or when JSON::LD raises. Kopje runs
// no JSON-LD processing, so it renames a type only in a body of a closed shape whose compaction it can show succeeds,
// and reads every other body's types as given: a retraction Mastodon applies may then be missed, never one it does not
// apply be applied. A retraction's body (RETRACTIONS) may hold more, each of a shape both Mastodon's compaction and
// jsonld.js write alike (test/fixtures/ld-signed/forms.json, "form 4").
const JSONLD_BUDGET = 1_000;
const UNSUPPORTED_JSONLD_KEYWORDS = new Set(["@graph", "@included", "@reverse"]);
const SECURITY_V1 = "https://w3id.org/security/v1";
const LANGUAGE_TAG = /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/;
const HTTP_IRI = /^https?:\/\//;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;

// check_jsonld_limits!'s count; Infinity for a key it refuses.
function jsonLdValues(value: unknown): number {
  let count = 0;
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    count++;
    if (Array.isArray(next)) {
      pending.push(...(next as unknown[]));
    } else if (isObject(next)) {
      for (const [key, member] of Object.entries(next)) {
        if (UNSUPPORTED_JSONLD_KEYWORDS.has(key)) {
          return Infinity;
        }
        pending.push(member);
      }
    }
  }
  return count;
}

const FULL_CONTEXT = [
  ...MASTODON_NAMED_CONTEXTS.at(-1)!,
  Object.fromEntries(Object.entries(MASTODON_CONTEXT_TERMS).map(([name, definitions]) => [name, definitions.at(-1)])),
];

export const FULL_CONTEXT_VALUES = jsonLdValues(FULL_CONTEXT);

function namesOf(url: string, test: (definition: unknown) => boolean): Set<string> {
  return new Set(Object.entries(definitionsOf(url)).flatMap(([name, definition]) => (test(definition) ? [name] : [])));
}

const typedId = (definition: unknown) => isObject(definition) && definition["@type"] === "@id";
const IRI_VALUED = new Set([...namesOf(AS, typedId), ...namesOf(SECURITY_V1, typedId)]);
const LANGUAGE_MAPS = namesOf(AS, (definition) => isObject(definition) && definition["@container"] === "@language");

type ContextRead = NonNullable<ReturnType<typeof readContext>>;

// Form 4: a string id that is no http(s) IRI and that the compaction and jsonld.js both write as given (forms.json).
function writtenAsGiven(value: string): boolean {
  const colon = value.indexOf(":");
  const scheme = value.slice(0, colon);
  const authority =
    colon > 0 && SCHEME.test(scheme) && !FULL_CONTEXT_MEANINGS.has(scheme) && value.startsWith("//", colon + 1);
  return !(
    value === "" ||
    /\s/.test(value) ||
    value.startsWith("@") ||
    (authority ? value.slice(colon + 3) : value).includes("//") ||
    (value.startsWith("_:") && (value.length === 2 || value.includes("_:", 2))) ||
    (colon > 0 && FULL_CONTEXT_PREFIXES.has(scheme)) ||
    value
      .split(/[?#]/, 1)[0]!
      .split("/")
      .some((segment) => segment === "." || segment === "..")
  );
}

// `received`: check_jsonld_limits!'s count of the body as received.
function mastodonCompacts(
  json: Json,
  { prefixes, meanings }: ContextRead,
  received: number,
  retracts: boolean,
): boolean {
  const context = json["@context"];
  if (
    received > JSONLD_BUDGET ||
    (json.proof !== undefined && !(retracts && namedThroughout([json.proof]))) ||
    !(Array.isArray(context) ? context : [context]).every(
      (entry) => entry === AS || entry === SECURITY_V1 || (retracts && definedAsSent(entry)),
    )
  ) {
    return false;
  }
  const kept = jsonLdValues(json.signature);
  const written = retracts
    ? retractionWritten(json, meanings)
    : 1 + FULL_CONTEXT_VALUES + kept + 3 * (received - 1 - jsonLdValues(context) - kept);
  if (written > JSONLD_BUDGET) {
    return false;
  }
  const iri = (value: unknown) =>
    typeof value === "string" && HTTP_IRI.test(expand(value, (prefix) => prefixes.get(prefix)) ?? "");
  const reference = (value: unknown) => iri(value) || (retracts && typeof value === "string" && writtenAsGiven(value));
  const typeName = (value: unknown) =>
    iri(value) || (typeof value === "string" && isName(value) && (retracts || (value !== "id" && value !== "type")));
  const iriValued = (key: string) => IRI_VALUED.has(key) || (retracts && meanings.get(key)?.coercion === "@id");
  const scalar = (key: string, value: unknown) =>
    (typeof value === "number" || typeof value === "boolean") && key !== "object" && key !== "actor";
  const texts = (value: unknown) =>
    typeof value === "string" || (Array.isArray(value) && value.every((item) => typeof item === "string"));
  const listed = (key: string) =>
    [meanings.get(key), FULL_CONTEXT_MEANINGS.get(key)].some(
      (meaning) => meaning?.containers.includes("@list") === true,
    );
  const node = Object.fromEntries(Object.entries(json).filter(([key]) => key !== "@context" && key !== "signature"));
  const pending: [string, unknown][] = [["", node]];
  while (pending.length > 0) {
    const [key, value] = pending.pop()!;
    if (LANGUAGE_MAPS.has(key)) {
      if (
        !(isObject(value)
          ? Object.entries(value).every(
              ([tag, member]) =>
                LANGUAGE_TAG.test(tag) &&
                (member === null ||
                  typeof member === "string" ||
                  (retracts && Array.isArray(member) && texts(member) && tag === tag.toLowerCase())),
            )
          : retracts && texts(value))
      ) {
        return false;
      }
    } else if (Array.isArray(value)) {
      if (value.some(Array.isArray) && (!retracts || listed(key))) {
        return false;
      }
      pending.push(...value.map((item): [string, unknown] => [key, item]));
    } else if (isObject(value)) {
      if (
        (Object.hasOwn(value, "id") && !reference(value.id)) ||
        (Object.hasOwn(value, "type") && !(Array.isArray(value.type) ? value.type : [value.type]).every(typeName))
      ) {
        return false;
      }
      pending.push(...Object.entries(value).filter(([member]) => member !== "id" && member !== "type"));
    } else if (iriValued(key) && value !== null && !reference(value) && !(retracts && scalar(key, value))) {
      return false;
    }
  }
  return true;
}

// Form 4. Pinned against Ruby's compaction of each captured body, and jsonld.js's of generated ones.
function retractionWritten(json: Json, meanings: ReadonlyMap<string, Meaning>): number {
  const node = Object.fromEntries(Object.entries(json).filter(([key]) => key !== "@context" && key !== "signature"));
  return FULL_CONTEXT_VALUES + jsonLdValues(json.signature) + writtenValues(node, meanings);
}

// For tests.
export function retractionWrittenBound(json: Json): number | null {
  const context = readContext(json["@context"]);
  if (context === null || !retraction(json.type, context.prefixes)) {
    return null;
  }
  return retractionWritten(referencesAsIris(json, context.meanings), context.meanings);
}

// A member whose name means the same on both sides is written under the name and counted as its own values; any other
// counts three for each value (a scalar may become a value object or a list).
function writtenValues(object: Json, meanings: ReadonlyMap<string, Meaning>): number {
  const [own, full] = scopedMeanings(object.type, meanings);
  let count = 1;
  for (const [key, value] of Object.entries(object)) {
    const meaning = own.get(key) ?? meanings.get(key);
    const compacted = full.get(key) ?? FULL_CONTEXT_MEANINGS.get(key);
    const asGiven =
      meaning?.key === compacted?.key &&
      ![meaning, compacted].some((each) => each?.contained === true) &&
      !FULL_CONTEXT_SHADOWED.has(key);
    count += asGiven ? ownValues(value, meanings) : 3 * jsonLdValues(value);
  }
  return count;
}

// The patch puts back an array the compaction shortens to its item.
function ownValues(value: unknown, meanings: ReadonlyMap<string, Meaning>): number {
  if (Array.isArray(value)) {
    return 1 + (value as unknown[]).reduce<number>((sum, item) => sum + ownValues(item, meanings), 0);
  }
  return isObject(value) ? writtenValues(value, meanings) : 1;
}

const FULL_CONTEXT_MEANINGS = readContext(FULL_CONTEXT)!.meanings;
const FULL_CONTEXT_PREFIXES = readContext(FULL_CONTEXT)!.prefixes;
const FULL_CONTEXT_NAMESPACES = [...FULL_CONTEXT_PREFIXES.values()];

// One under a namespace of full_context's prefixes is written as a compact IRI (`as:Public`).
const iriAsGiven = (value: unknown): value is string =>
  typeof value === "string" &&
  HTTP_IRI.test(value) &&
  !FULL_CONTEXT_NAMESPACES.some((namespace) => value.startsWith(namespace));

function fullTypeNames(): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [name, { iri, typeName }] of FULL_CONTEXT_MEANINGS) {
    if (typeName && iri !== null && !iri.startsWith("@")) {
      if (names.has(iri)) {
        throw new Error(`${iri} has two type names`);
      }
      names.set(iri, name);
    }
  }
  return names;
}

const FULL_TYPE_NAMES = fullTypeNames();

// As JSON-LD expands them under one term.
const leaves = (value: unknown): unknown[] => (Array.isArray(value) ? value.flatMap(leaves) : [value]);

// JSON-LD's order of names (Term Selection's ties, a node's types).
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Term Selection: any value a name does not take is written under the name's IRI, which no reader reads.
function takes(meaning: Meaning | undefined, value: unknown): boolean {
  const coercion = meaning?.coercion ?? null;
  if (coercion === "@id" || coercion === "@vocab") {
    return typeof value === "string" || isObject(value);
  }
  return coercion === null || coercion === "@json" || !isObject(value);
}

// A language map only as a map that holds a text (else written under another name, `content` for `contentMap`); a list
// only if the name takes every member.
function writtenUnder(meaning: Meaning | undefined, value: unknown): unknown {
  if (meaning?.containers.includes("@language") === true) {
    const texts = isObject(value) && leaves(Object.values(value)).some((text) => text !== null);
    return value === null || texts ? value : undefined;
  }
  const values = leaves(value).filter((item) => item !== null);
  const taken = values.filter((item) => takes(meaning, item));
  if (taken.length === values.length) {
    return value;
  }
  return taken.length === 0 || meaning?.containers.includes("@list") === true ? undefined : taken;
}

// Term Selection always prefers the shorter name, so the compaction never writes these (`expiration` is `expires`).
function shadowedNames(): ReadonlySet<string> {
  const first = new Map<string, string>();
  for (const name of [...FULL_CONTEXT_MEANINGS.keys()].toSorted((a, b) => a.length - b.length || byCodePoint(a, b))) {
    const { key } = FULL_CONTEXT_MEANINGS.get(name)!;
    if (!first.has(key)) {
      first.set(key, name);
    }
  }
  return new Set([...FULL_CONTEXT_MEANINGS].filter(([name, { key }]) => first.get(key) !== name).map(([name]) => name));
}

const FULL_CONTEXT_SHADOWED = shadowedNames();

const SENSITIVE_IRI = FULL_CONTEXT_MEANINGS.get("sensitive")?.iri;

// A `sensitive` the body defines otherwise is still written under the name, and Mastodon marks the status as its
// boolean column casts the value. Kopje reads it as true wherever Mastodon may mark it, so a status Mastodon marks is
// never shown unmarked; a lone number is true, 0 included, since JSON does not tell an integer 0 from a float 0.0.
function marksSensitive(meaning: Meaning | undefined, value: unknown): boolean {
  if (meaning === undefined || meaning.iri !== SENSITIVE_IRI || value === null) {
    return false;
  }
  const plain = meaning.coercion === "@id" || meaning.coercion === "@vocab";
  const asIs =
    plain && !meaning.containers.includes("@list") && (typeof value === "boolean" || typeof value === "number");
  return !asIs || typeof value === "number" || railsBoolean(value) === true;
}

function scopedMeanings(
  types: unknown,
  meanings: ReadonlyMap<string, Meaning>,
): [Map<string, Meaning>, Map<string, Meaning>] {
  const body = new Map<string, Meaning>();
  const full = new Map<string, Meaning>();
  for (const name of leaves(types)
    .filter((type): type is string => typeof type === "string" && isName(type))
    .toSorted(byCodePoint)) {
    const meaning = meanings.get(name);
    const iri = meaning?.iri ?? null;
    const compacted = iri === null ? undefined : FULL_TYPE_NAMES.get(iri);
    for (const [scoped, definitions] of [
      [body, meaning?.scoped],
      [full, compacted === undefined ? undefined : FULL_CONTEXT_MEANINGS.get(compacted)?.scoped],
    ] as const) {
      for (const [key, value] of definitions ?? []) {
        scoped.set(key, value);
      }
    }
  }
  return [body, full];
}

// ID-1: members and types are read only where Mastodon's compaction under full_context writes them so; any other is
// renamed `_:name`, which neither reads. A name full_context defines and the body leaves undefined (`QuoteRequest`,
// `Hashtag`, `sensitive`, `quote`, `interactionPolicy`, …) is written as `_:name`; where Mastodon gives the compaction
// up otherwise, a renamed name is read less than Mastodon reads it (docs/mastodon-deviations.md).
function namedAsCompacted(json: Json, meanings: ReadonlyMap<string, Meaning>): Json {
  const blank = (name: string) => `_:${name}`;
  const typeNamed = (name: string) => {
    const meaning = meanings.get(name);
    if (meaning === undefined) {
      return FULL_CONTEXT_MEANINGS.has(name) ? blank(name) : name;
    }
    return meaning.iri?.startsWith("@") || (meaning.iri !== null && FULL_TYPE_NAMES.get(meaning.iri) === name)
      ? name
      : blank(name);
  };
  const typed = (value: unknown) => (typeof value === "string" && isName(value) ? typeNamed(value) : value);
  const member = (
    key: string,
    value: unknown,
    [own, full]: [Map<string, Meaning>, Map<string, Meaning>],
  ): [string, unknown] => {
    const meaning = own.get(key) ?? meanings.get(key);
    if (meaning?.key !== (full.get(key) ?? FULL_CONTEXT_MEANINGS.get(key))?.key) {
      return key === "sensitive" && marksSensitive(meaning, value) ? [key, true] : [blank(key), node(value)];
    }
    if (key === "type") {
      return [key, Array.isArray(value) ? value.map(typed) : typed(value)];
    }
    const written = FULL_CONTEXT_SHADOWED.has(key) ? undefined : writtenUnder(meaning, value);
    if (written === undefined) {
      return [blank(key), node(value)];
    }
    return [key, meaning?.containers.includes("@language") === true ? written : node(written)];
  };
  const members = (object: Json, kept?: ReadonlySet<string>): Json => {
    const scoped = scopedMeanings(object.type, meanings);
    return Object.fromEntries(
      Object.entries(object).map(([key, value]) => (kept?.has(key) ? [key, value] : member(key, value, scoped))),
    );
  };
  const node = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(node) : isObject(value) ? members(value) : value;
  return members(json, AS_RECEIVED);
}

const AS_RECEIVED: ReadonlySet<string> = new Set(["@context", "signature", "proof"]);

const preloaded = (url: string) => {
  const document = preloadedContexts[url];
  return document === undefined
    ? Promise.reject(new Error(`Not a preloaded JSON-LD context: ${url}`))
    : Promise.resolve({ document, documentUrl: url, contextUrl: null });
};

const PROOF_CONTEXTS: ReadonlySet<string> = new Set([AS, ...SIGNED_CONTEXT_URLS.keys()]);

// jsonld.js processes a context again in each node whose active context differs, so their number, more than their
// size, makes a proof's expansion cost. A real body and its proof give a dozen.
const PROOF_CONTEXT_LIMIT = 32;

const contextEntries = (value: unknown) => (Array.isArray(value) ? value.length : value === undefined ? 0 : 1);

const nodeContexts = (node: Json) =>
  contextEntries(node["@context"]) + contextEntries(node.type) + contextEntries(node["@type"]);

const memberContexts = (key: string, member: unknown) =>
  SCOPED_NAMES.has(key) ? Math.max(1, leaves(member).length) : 0;

function pastContextLimit(json: Json): boolean {
  let given = 0;
  const pending: unknown[] = [json];
  while (pending.length > 0 && given <= PROOF_CONTEXT_LIMIT) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...(value as unknown[]));
    } else if (isObject(value)) {
      given += nodeContexts(value);
      for (const [key, member] of Object.entries(value)) {
        given += memberContexts(key, member);
        if (key !== "@context" && key !== "@value" && !(LANGUAGE_MAPS.has(key) && isObject(member))) {
          pending.push(member);
        }
      }
    }
  }
  return given > PROOF_CONTEXT_LIMIT;
}

// JSON-LD processes a property-scoped context wherever the name is a key, as it does wherever the name is a type.
function scopedNames(definitions: Json, names: Set<string>): Set<string> {
  for (const [name, definition] of Object.entries(definitions)) {
    if (isObject(definition) && definition["@context"] !== undefined) {
      names.add(name);
      if (isObject(definition["@context"])) {
        scopedNames(definition["@context"], names);
      }
    }
  }
  return names;
}
const SCOPED_NAMES: ReadonlySet<string> = [...URL_DEFINITIONS.values()].reduce(
  (names, definitions) => scopedNames(definitions, names),
  new Set<string>(),
);

// Every other key that starts with @ Ruby's json-ld drops and jsonld.js keeps as a member, so a proof with one is not
// compared. Ruby's ^ and $ match at each line (context.rb); JavaScript's m flag also ends a line at \r, U+2028 and
// U+2029, so it matches more lines than Ruby's, never fewer.
const RUBY_KEYWORD_LIKE = /^@[a-zA-Z]+$/m;
const NODE_KEYWORDS: ReadonlySet<string> = new Set([
  "@context",
  "@id",
  "@type",
  "@value",
  "@language",
  "@direction",
  "@index",
  "@list",
  "@set",
  "@nest",
]);

// A proof as Mastodon's JSON-LD library and jsonld.js both expand it, or undefined. A @set object is read as its value,
// as Mastodon's library reads it, so one of nothing leaves nothing where jsonld.js leaves an empty node.
function comparableProof(value: unknown, contexts: { left: number }, nested = false): { value: unknown } | undefined {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      const comparable = comparableProof(item, contexts, nested);
      if (comparable === undefined) {
        return undefined;
      }
      items.push(comparable.value);
    }
    return { value: items };
  }
  if (!isObject(value)) {
    return { value };
  }
  const { "@context": context } = value;
  contexts.left -= nodeContexts(value);
  if (contexts.left < 0) {
    return undefined;
  }
  if (context !== undefined) {
    const urls = (Array.isArray(context) ? context : [context]).every(
      (url) => typeof url === "string" && PROOF_CONTEXTS.has(url),
    );
    if (!urls && readContext(context) === null) {
      return undefined;
    }
  }
  if (Object.hasOwn(value, "@set")) {
    if (nested || !Object.keys(value).every((key) => key === "@set" || key === "@index")) {
      return undefined;
    }
    return comparableProof(value["@set"], contexts);
  }
  const members: [string, unknown][] = [];
  for (const [key, member] of Object.entries(value)) {
    if (!NODE_KEYWORDS.has(key) && (key.startsWith("@") || RUBY_KEYWORD_LIKE.test(key))) {
      return undefined;
    }
    if ((contexts.left -= memberContexts(key, member)) < 0) {
      return undefined;
    }
    const comparable =
      key === "@context" || key === "@value" || (LANGUAGE_MAPS.has(key) && isObject(member))
        ? { value: member }
        : comparableProof(member, contexts, key === "@nest");
    if (comparable === undefined) {
      return undefined;
    }
    members.push([key, comparable.value]);
  }
  return { value: Object.fromEntries(members) };
}

const PROOF_IRI = "https://w3id.org/security#proof";

// In the data-integrity contexts a proof is a @graph container, which Mastodon's compaction writes under a @graph key
// check_jsonld_limits! refuses. jsonld.js, unlike JSON-LD 1.1 and Mastodon's json-ld, drops from a @graph container an
// empty node, a value, a list and a bare node reference, so the value is expanded under an undefined IRI instead.
// RES-6: Mastodon's 1,000 values and PROOF_CONTEXT_LIMIT bound the expansion.
async function proofExpandsToSomething(json: Json): Promise<boolean> {
  const left = PROOF_CONTEXT_LIMIT - contextEntries(json["@context"]) - contextEntries(json.type);
  const proof = left < 0 ? undefined : comparableProof(json.proof, { left });
  if (proof === undefined) {
    return false;
  }
  const probe = {
    "@context": json["@context"],
    ...(Object.hasOwn(json, "type") ? { type: json.type } : {}),
    [PROOF_IRI]: proof.value,
  };
  try {
    const [node] = await jsonld.expand(probe, { documentLoader: preloaded });
    const kept = node?.[PROOF_IRI];
    return Array.isArray(kept) && kept.length > 0;
  } catch {
    return false;
  }
}

// A proof elsewhere than at the top is not shown: Kopje then reads the body as named.
async function mastodonReadsAsReceived(
  json: Json,
  meanings: ReadonlyMap<string, Meaning>,
  received: number,
): Promise<boolean> {
  if (received > JSONLD_BUDGET) {
    return true;
  }
  const graph = meanings.get("proof")?.containers.includes("@graph") === true;
  return graph && json.proof !== undefined && (await proofExpandsToSomething(json));
}

// The compaction writes a type given as a compact or absolute IRI as the vocabulary's name for that IRI, and the patch
// puts no type back.
export type TypeReader = (type: string) => string;

// Rule (4): Ruby's json-ld sorts the values of every key that expands to @type (expand.rb, compact.rb), and a string
// compared with another value or nil raises; a @set beside a single type raises a NoMethodError. ProcessActivityService
// rescues neither, so Mastodon applies nothing.
function typesSortable(json: Json): boolean {
  const pending: unknown[] = [json];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...(value as unknown[]));
    } else if (isObject(value)) {
      // As Ruby's Array().
      const types = ["type", "@type"].flatMap((key) => (Object.hasOwn(value, key) ? [value[key]].flat() : []));
      if (
        (types.length > 1 && types.some((type) => typeof type !== "string" || RUBY_KEYWORD_LIKE.test(type))) ||
        (types.length > 0 && Object.hasOwn(value, "@set"))
      ) {
        return false;
      }
      for (const [key, member] of Object.entries(value)) {
        if (key !== "@context" && !(value === json && key === "signature")) {
          pending.push(member);
        }
      }
    }
  }
  return true;
}

// JSON-LD 1.1's keywords (§1.7).
const JSONLD_KEYWORDS: ReadonlySet<string> = new Set([
  "@base",
  "@container",
  "@context",
  "@direction",
  "@graph",
  "@id",
  "@import",
  "@included",
  "@index",
  "@json",
  "@language",
  "@list",
  "@nest",
  "@none",
  "@prefix",
  "@propagate",
  "@protected",
  "@reverse",
  "@set",
  "@type",
  "@value",
  "@version",
  "@vocab",
]);

function controlOrBreak(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

// Mastodon (3.5 to 5.0) or Fedify.
const SENDER_DEFINITIONS = new Map<string, readonly unknown[]>();
for (const terms of [MASTODON_CONTEXT_TERMS, MASTODON_OLM_TERMS, FEDIFY_CONTEXT_TERMS]) {
  for (const [name, definitions] of Object.entries(terms)) {
    SENDER_DEFINITIONS.set(name, [...(SENDER_DEFINITIONS.get(name) ?? []), ...definitions]);
  }
}

function definedAsSent(entry: unknown): boolean {
  return (
    isObject(entry) &&
    Object.entries(entry).every(([name, definition]) =>
      (SENDER_DEFINITIONS.get(name) ?? []).some((written) => sameDefinition(written, definition)),
    )
  );
}

// No URL twice: readContext reads each entry, so a repeated one would multiply its work.
function contextAsSent(context: unknown): boolean {
  const entries = [context].flat();
  const urls = entries.filter((entry) => typeof entry === "string");
  return (
    new Set(urls).size === urls.length && entries.every((entry) => typeof entry === "string" || definedAsSent(entry))
  );
}

const PLAIN_TERM = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const NO_SPACE = /^\S+$/;
const typeAsSent = (type: unknown) =>
  typeof type === "string" &&
  (PLAIN_TERM.test(type) || (ABSOLUTE_IRI.test(type) && NO_SPACE.test(type) && !controlOrBreak(type)));

// Fedify writes one proof for each Ed25519 key it signs with; Mastodon writes none.
const MAX_PROOFS = 4;
function proofAsSent(proof: unknown): boolean {
  const items = [proof].flat();
  return (
    items.length > 0 &&
    items.length <= MAX_PROOFS &&
    items.every(
      (item) =>
        isObject(item) &&
        Object.entries(item).every(([key, value]) =>
          key === "@context"
            ? contextAsSent(value) && readContext(value) !== null
            : isName(key) && typeof value === "string",
        ),
    )
  );
}

// Rule (5) (ID-1, RES-6): Mastodon 3.5 to 4.7.5, Fedify and every corpus sender write nothing outside it, so a body
// outside it is refused where Mastodon may apply it; the deviations page lists the forms.
function senderShaped(json: Json): boolean {
  if (!contextAsSent(json["@context"]) || (Object.hasOwn(json, "proof") && !proofAsSent(json.proof))) {
    return false;
  }
  const pending: unknown[] = [json];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...(value as unknown[]));
    } else if (isObject(value)) {
      for (const [key, member] of Object.entries(value)) {
        if (controlOrBreak(key) || (key.startsWith("@") && !JSONLD_KEYWORDS.has(key))) {
          return false;
        }
        if (key === "@context") {
          continue;
        }
        if ((key === "type" || key === "@type") && ![member].flat().every(typeAsSent)) {
          return false;
        }
        pending.push(member);
      }
    }
  }
  return true;
}

// For tests: all but rule (5), or a retraction read as any other activity.
export type Rules = { senderShapes?: boolean; retractions?: boolean };

const keysAndTypesReadable = (json: Json) => bodyKeysReadable(json) && typesSortable(json);

// Each retraction ends what its signer did or holds or lifts its own block, and the envelope holds its actor to the
// signer, so a misreading grants nothing the signer could not send directly. Every other type keeps the reading as
// received, where a misreading could grant something new.
const RETRACTIONS: ReadonlySet<string> = new Set(["Reject", "Undo", "Block", "Delete"]);

function retraction(type: unknown, prefixes: Prefixes): boolean {
  if (typeof type !== "string") {
    return false;
  }
  const name = isName(type) ? type : TYPE_NAMES.get(expand(type, (prefix) => prefixes.get(prefix)) ?? "");
  return name !== undefined && RETRACTIONS.has(name);
}

// Mastodon tells a relay by the compaction's actor, which writes a one-element array as its element
// (process_activity_service.rb different_actor?). Any other array makes the activity refused.
function actorAsCompacted(json: Json): Json | null {
  if (!Array.isArray(json.actor)) {
    return json;
  }
  const [actor, ...rest] = leaves(json.actor);
  const single = rest.length === 0 && (iriAsGiven(actor) || (isObject(actor) && iriAsGiven(actor.id)));
  return single ? { ...json, actor } : null;
}

// Form 3: an object whose only key is @id, under a name typed @id with no container on both sides, is expanded as its
// IRI, and the patch puts back no object the compaction made a string, so Mastodon reads the IRI.
function referencesAsIris(json: Json, meanings: ReadonlyMap<string, Meaning>): Json {
  let read = false;
  const reference = (value: unknown): unknown => {
    const iri = isObject(value) ? value["@id"] : undefined;
    if (!iriAsGiven(iri) || Object.keys(value as Json).length !== 1) {
      return node(value);
    }
    read = true;
    return iri;
  };
  const members = (object: Json, kept?: ReadonlySet<string>): Json => {
    const [own, full] = scopedMeanings(object.type, meanings);
    return Object.fromEntries(
      Object.entries(object).map(([key, value]) => {
        const meaning = own.get(key) ?? meanings.get(key);
        const compacted = full.get(key) ?? FULL_CONTEXT_MEANINGS.get(key);
        // A language map is left as received, for rule (3) to refuse a reference in it, as JSON-LD refuses the map.
        if (kept?.has(key) || [meaning, compacted].some((each) => each?.containers.includes("@language") === true)) {
          return [key, value];
        }
        const references =
          meaning !== undefined &&
          meaning.key === compacted?.key &&
          meaning.coercion === "@id" &&
          !meaning.contained &&
          !compacted.contained &&
          !FULL_CONTEXT_SHADOWED.has(key);
        return [key, references ? (Array.isArray(value) ? value.map(reference) : reference(value)) : node(value)];
      }),
    );
  };
  const node = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(node) : isObject(value) ? members(value) : value;
  const body = members(json, AS_RECEIVED);
  return read ? body : json;
}

// JavaScript orders keys shaped like array indexes first; Ruby keeps them as written. In an object holding one, Kopje
// cannot tell where Mastodon's patch stops.
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;
const arrayIndex = (key: string) => ARRAY_INDEX.test(key) && Number(key) < 2 ** 32 - 1;

const READ_MEMBERS: ReadonlySet<string> = new Set(["id", "type", "actor", "object"]);

// Form 2: patch_for_forwarding! (json_ld_helper.rb) stops at the first array whose length the compaction changed,
// leaving every member after it as the compaction wrote it. Kopje tells the stop only under a name typed @id with no
// container on both sides; a member Kopje's readers read (READ_MEMBERS) that it cannot read as Mastodon does at or
// after a stop makes the activity refused (null), where Mastodon seeks no account or raises (ID-6).
// `named` is `json` as namedAsCompacted names it, member for member.
function patchedAsMastodon(json: Json, named: Json, meanings: ReadonlyMap<string, Meaning>): Json | null {
  let refused = false;
  const iri = (item: unknown) => typeof item === "string" && HTTP_IRI.test(item);
  const iris = (value: unknown[]) => leaves(value).every((item) => item === null || iri(item));
  const told = (value: unknown[], meaning: Meaning | undefined, compacted: Meaning | undefined) =>
    meaning?.coercion === "@id" &&
    !meaning.contained &&
    compacted?.contained === false &&
    (iris(value) || value.every((item) => iri(item) || isObject(item)));
  const written = (value: unknown[]) => leaves(value).filter((item) => item !== null).length;
  const asGiven = (item: unknown) =>
    iriAsGiven(item) || (isObject(item) && (!Object.hasOwn(item, "id") || iriAsGiven(item.id)));
  const compacted = (member: unknown, meaning: Meaning | undefined, read?: string): unknown => {
    const values =
      Array.isArray(member) && meaning?.coercion === "@id" && !meaning.contained
        ? leaves(member).filter((item) => item !== null)
        : undefined;
    const shown = values?.every(asGiven) === true;
    let value = shown ? (values.length === 1 ? values[0] : values) : member;
    if (read === "type") {
      value = Array.isArray(member) && member.length === 1 ? member[0] : member;
    } else if (read !== undefined && !shown && !(value === null || iriAsGiven(value) || isObject(value))) {
      refused = true;
    }
    const inner = read !== undefined;
    return Array.isArray(value) ? value.map((item) => unpatched(item, inner)) : unpatched(value, inner);
  };
  const unpatched = (value: unknown, through: boolean): unknown => {
    if (!isObject(value)) {
      return value;
    }
    const [, full] = scopedMeanings(value.type, meanings);
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [
        key,
        key.startsWith("_:")
          ? member
          : compacted(
              member,
              full.get(key) ?? FULL_CONTEXT_MEANINGS.get(key),
              through && READ_MEMBERS.has(key) ? key : undefined,
            ),
      ]),
    );
  };
  // A type is read alike either way but a one-element array, which undoAsMastodon refuses in an Undo.
  const either = (member: unknown, read: string): void => {
    if (read === "type" || member === null || iriAsGiven(member)) {
      return;
    }
    if (!isObject(member)) {
      refused = true;
      return;
    }
    for (const [key, value] of Object.entries(member)) {
      if (READ_MEMBERS.has(key)) {
        either(value, key);
      }
    }
  };
  const patched = (got: Json, read: Json, top: boolean, through: boolean): Json => {
    const keys = Object.keys(got);
    const names = Object.keys(read);
    const readHere = (key: string) => through && READ_MEMBERS.has(key) && !(top && key === "actor");
    if (keys.some(arrayIndex) || names.length !== keys.length) {
      for (const name of names.filter(readHere)) {
        either(read[name], name);
      }
      return read;
    }
    const [own, full] = scopedMeanings(got.type, meanings);
    let stopped = false;
    let untold = false;
    return Object.fromEntries(
      keys.map((key, index) => {
        const name = names[index]!;
        const value = got[key];
        const member = read[name];
        const compactedMeaning = full.get(key) ?? FULL_CONTEXT_MEANINGS.get(key);
        if ((top && AS_RECEIVED.has(key)) || key === "@context" || key === "signature" || name !== key) {
          return [name, member];
        }
        const reads = readHere(key) ? key : undefined;
        if (stopped) {
          return [name, compacted(member, compactedMeaning, reads)];
        }
        if (Array.isArray(value)) {
          const values = value as unknown[];
          if (!told(values, own.get(key) ?? meanings.get(key), compactedMeaning)) {
            untold = true;
          } else if (written(values) !== values.length) {
            stopped = true;
            return [name, compacted(member, compactedMeaning, reads)];
          }
        }
        if (untold && reads !== undefined) {
          either(member, reads);
        }
        if (isObject(value) && isObject(member)) {
          return [name, patched(value, member, false, reads !== undefined)];
        }
        if (!Array.isArray(value)) {
          return [name, member];
        }
        const values = value as unknown[];
        const elements = Array.isArray(member) && member.length === values.length ? (member as unknown[]) : undefined;
        return [
          name,
          elements?.map((item, at) => {
            const given = values[at];
            return isObject(given) && isObject(item) ? patched(given, item, false, false) : item;
          }) ?? member,
        ];
      }),
    );
  };
  const body = patched(json, named, true, true);
  return refused ? null : body;
}

// Rule (5), then (1) and (2), then a retraction's references read as IRIs where Kopje shows the compaction succeeds,
// then (3) and (4). null when the rules refuse the body.
function readBody(
  json: Json,
  { senderShapes = true, retractions = true }: Rules,
): { body: Json; context: NonNullable<ReturnType<typeof readContext>>; received: number; retracts: boolean } | null {
  if (senderShapes && !senderShaped(json)) {
    return null;
  }
  const context = readContext(json["@context"]);
  if (context === null) {
    return null;
  }
  const retracts = retractions && retraction(json.type, context.prefixes);
  const references = retracts ? referencesAsIris(json, context.meanings) : json;
  const received = jsonLdValues(json);
  const body =
    references !== json && keysAndTypesReadable(references) && mastodonCompacts(references, context, received, retracts)
      ? references
      : json;
  return keysAndTypesReadable(body) ? { body, context, received, retracts } : null;
}

// Run after withinJsonBounds, so the work is bounded by its values (RES-6).
export async function ldSignedReading(
  json: Json,
  rules: Rules = {},
): Promise<{ readType: TypeReader; body: Json; undefinedCollections?: { received: unknown } } | null> {
  const read = readBody(json, rules);
  if (read === null) {
    return null;
  }
  const { body, context, received, retracts } = read;
  let compacts: boolean | undefined;
  const shown = () => (compacts ??= mastodonCompacts(body, context, received, retracts));
  const readType: TypeReader = (type) => {
    const iri = expand(type, (prefix) => context.prefixes.get(prefix));
    const name = iri === null ? undefined : TYPE_NAMES.get(iri);
    return name !== undefined && shown() ? name : type;
  };
  if (await mastodonReadsAsReceived(json, context.meanings, received)) {
    return { readType, body: json };
  }
  const named = namedAsCompacted(body, context.meanings);
  if (!(retracts && shown()) || inboxRaises(json)) {
    const received = undefinedCollections(body, named, context.meanings, readType);
    if (received === undefined) {
      return { readType, body: named };
    }
    return (await compactedPastLimits(json))
      ? { readType, body: json }
      : { readType, body: named, undefinedCollections: received };
  }
  const patched = patchedAsMastodon(body, named, context.meanings);
  const actor = patched === null ? null : actorAsCompacted(patched);
  const undo = actor === null ? null : undoAsMastodon(actor, readType);
  return undo === null ? null : { readType, body: undo };
}

// The Update(Person) of Mastodon before 4.6.12 and 4.7.6 leaves `featuredCollections` undefined, so the reading renames
// it; the Store then keeps the stored collections URL (inbound.ts keepingCollections).
function undefinedCollections(
  body: Json,
  named: Json,
  meanings: ReadonlyMap<string, Meaning>,
  readType: TypeReader,
): { received: unknown } | undefined {
  const object = body.object;
  const read = named.object;
  if (
    typeof named.type !== "string" ||
    readType(named.type) !== "Update" ||
    !isObject(object) ||
    !isObject(read) ||
    idOf(read) === null ||
    idOf(read) !== idOf(named.actor) ||
    !typeIs(read.type, ACTOR_TYPES) ||
    !Object.hasOwn(object, "featuredCollections") ||
    !Object.hasOwn(read, "_:featuredCollections") ||
    collectionHref(object.featuredCollections) === null
  ) {
    return undefined;
  }
  const [own] = scopedMeanings(object.type, meanings);
  const meaning = own.get("featuredCollections") ?? meanings.get("featuredCollections");
  return meaning === undefined ? { received: object.featuredCollections } : undefined;
}

// check_jsonld_limits! after JsonLdHelper#compact. A body past PROOF_CONTEXT_LIMIT's contexts, or one jsonld.js
// refuses, is taken as within the limits; Kopje then reads less than Mastodon and keeps the stored collections URL, so
// no value Mastodon would not read is adopted (RES-6).
async function compactedPastLimits(json: Json): Promise<boolean> {
  const { signature, ...unsigned } = json;
  if (pastContextLimit(unsigned)) {
    return false;
  }
  try {
    const compacted = (await jsonld.compact(unsigned, FULL_CONTEXT, { documentLoader: preloaded })) as Json;
    return jsonLdValues({ ...compacted, signature }) > JSONLD_BUDGET;
  } catch {
    return false;
  }
}

// Mastodon's inbox answers 500 before it queues the job (inboxes_controller.rb:7 and :29-38,
// skip_unknown_actor_activity) for a plain `Delete` or `Update` whose object is an array: value_or_id raises
// (json_ld_helper.rb:83-85).
function inboxRaises(json: Json): boolean {
  return json.type === "Delete" && Array.isArray(json.object);
}

// Refused (null) where Mastodon applies nothing and Kopje's handler would end nothing either (ID-6): undo.rb seeks what
// to end by value_or_id, which raises on an array, and takes no array as a type. An undone type the patch leaves as an
// empty array is written as null by the compaction, so undo.rb reads an Undo by reference (forms.json).
const UNDONE_BY_TARGET: ReadonlySet<string> = new Set(["Follow", "Block", "Like", "Accept"]);
function undoAsMastodon(read: Json, readType: TypeReader): Json | null {
  const undone = read.object;
  if (typeof read.type !== "string" || readType(read.type) !== "Undo" || !isObject(undone)) {
    return read;
  }
  if (Array.isArray(undone.type)) {
    if (undone.type.length > 0) {
      return null;
    }
    const { type: _, ...typeless } = undone;
    return { ...read, object: typeless };
  }
  const byTarget = typeof undone.type === "string" && UNDONE_BY_TARGET.has(readType(undone.type));
  return byTarget && Array.isArray(undone.object) ? null : read;
}

export function ldSignedBodyReadable(json: Json, rules: Rules = {}): boolean {
  return readBody(json, rules) !== null;
}

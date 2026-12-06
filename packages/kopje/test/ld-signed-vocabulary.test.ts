import { preloadedContexts } from "@fedify/fedify";
import * as vocab from "@fedify/vocab";
import jsonld from "jsonld/dist/jsonld.esm.js";
import { describe, expect, it } from "vitest";

import { FEDIFY_CONTEXT_TERMS } from "../src/federation/fedify-context";
import {
  ACTIVITY_VOCABULARY,
  FULL_CONTEXT_VALUES,
  inlineDefinitionIris,
  ldSignedBodyReadable,
  ldSignedReading,
  type Rules,
  SIGNED_CONTEXT_URLS,
} from "../src/federation/ld-signed-body";
import { MASTODON_CONTEXT_TERMS, MASTODON_OLM_TERMS } from "../src/federation/mastodon-context";
import contextMaps from "./fixtures/ld-signed/context-maps.json";
import corpus from "./fixtures/ld-signed/corpus.json";
import forms from "./fixtures/ld-signed/forms.json";

// ID-1.

type Json = Record<string, unknown>;
const SECOND_LAYER: Rules = { senderShapes: false };
type ActiveContext = Awaited<ReturnType<typeof jsonld.processContext>>;

const AS = "https://www.w3.org/ns/activitystreams";
const MASTODON_PREFIXES = ["toot", "schema", "ostatus", "gts"];

const documentLoader = (url: string) => {
  if (!Object.hasOwn(preloadedContexts, url)) {
    return Promise.reject(new Error(`not preloaded: ${url}`));
  }
  return Promise.resolve({ contextUrl: null, document: preloadedContexts[url], documentUrl: url });
};
const options = { documentLoader };
const process = (active: ActiveContext, local: unknown) => jsonld.processContext(active, local, options);
const initial = () => jsonld.processContext({}, null, options);

// Mastodon 4.7.7's full_context, as its own compaction writes it (the corpus's readings); 5.0.0's is the same
// (context_helper.rb unchanged), which its rows of the corpus show.
const fullContext = (corpus as { reference: string; mastodon?: Json }[]).find((entry) => entry.mastodon)!.mastodon![
  "@context"
] as unknown[];

const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
const isName = (key: string) => key !== "" && !key.startsWith("@") && !key.includes(":");

function definitions(url: string): Json {
  return (preloadedContexts[url] as { "@context": Json })["@context"];
}

const asNames = Object.keys(definitions(AS)).filter(isName);

// What a term definition means, without jsonld.js's bookkeeping (a protected flag included: protection changes no
// meaning, and redefining a protected term is an error, on which Mastodon reads the body as received).
type Definition = ActiveContext["mappings"] extends Map<string, infer D> ? D : never;
const meaning = (definition: Definition | undefined) =>
  JSON.stringify(
    definition === undefined || definition === null
      ? null
      : (["@id", "@type", "@container", "@language", "@direction", "@context", "reverse"] as const).map((key) =>
          key in definition ? (definition as Record<string, unknown>)[key] : undefined,
        ),
  );
const extension = fullContext.at(-1) as Json;

describe("ldSignedBodyReadable's tables", () => {
  it("full_context counts as many values against Mastodon's JSON-LD limit as its own compaction writes", () => {
    const values = (value: unknown): number =>
      1 +
      (Array.isArray(value)
        ? value.reduce<number>((sum, member) => sum + values(member), 0)
        : value !== null && typeof value === "object"
          ? Object.values(value).reduce<number>((sum, member) => sum + values(member), 0)
          : 0);
    expect(FULL_CONTEXT_VALUES).toBe(values(fullContext));
  });

  it("every compaction of the corpus, by Mastodon 4.7.7 and 5.0.0, is under one full_context", () => {
    const readings = (corpus as { reference: string; mastodon?: Json }[]).filter((entry) => entry.mastodon);
    expect(new Set(readings.map((entry) => entry.reference))).toEqual(new Set(["mastodon-4.7.7", "mastodon-5.0.0"]));
    for (const entry of readings) {
      expect(entry.mastodon!["@context"], entry.reference).toEqual(fullContext);
    }
  });

  it("the vocabulary is jsonld.js's processing of Mastodon 4.7.7's full_context, restricted to its names", async () => {
    expect(fullContext.slice(0, -1)).toEqual([
      AS,
      "https://w3id.org/security/v1",
      "https://www.w3.org/ns/cid/v1",
      "https://purl.archive.org/socialweb/webfinger",
    ]);
    const active = await process(await initial(), fullContext);
    const names = [...asNames, ...Object.keys(extension).filter((name) => !MASTODON_PREFIXES.includes(name))];
    const computed = new Map(names.map((name) => [name, active.mappings.get(name)?.["@id"]]));
    expect(Object.fromEntries(ACTIVITY_VOCABULARY)).toEqual(Object.fromEntries(computed));
  });

  // A processing error counts as keeping the vocabulary: Mastodon then reads the body as received.
  async function keeps(url: string, after: boolean): Promise<boolean> {
    const vocabularyIris = new Set(ACTIVITY_VOCABULARY.values());
    const baseline = await process(await initial(), AS);
    let active: ActiveContext;
    try {
      active = after ? await process(baseline, url) : await process(await process(await initial(), url), AS);
    } catch {
      return true;
    }
    const kept = async (context: ActiveContext, depth: number): Promise<boolean> => {
      if (context["@vocab"] !== baseline["@vocab"] || context["@base"] !== baseline["@base"]) {
        return false;
      }
      for (const name of asNames) {
        if (meaning(context.mappings.get(name)) !== meaning(baseline.mappings.get(name))) {
          return false;
        }
      }
      for (const [name, definition] of context.mappings) {
        const iri = definition?.["@id"];
        const term = ACTIVITY_VOCABULARY.get(name);
        if (term !== undefined ? iri !== term : iri === undefined || iri.startsWith("@") || vocabularyIris.has(iri)) {
          return false;
        }
        if (definition?.["@context"] !== undefined && depth < 4) {
          let scoped: ActiveContext;
          try {
            scoped = await process(context, definition["@context"]);
          } catch {
            continue;
          }
          if (!(await kept(scoped, depth + 1))) {
            return false;
          }
        }
      }
      return true;
    };
    return kept(active, 0);
  }

  it("the allowed context URLs are the preloaded ones that keep the vocabulary, by position", async () => {
    const computed = new Map<string, "anywhere" | "before-activitystreams">();
    for (const url of Object.keys(preloadedContexts).filter((url) => url !== AS)) {
      const after = await keeps(url, true);
      const before = await keeps(url, false);
      if (after && before) {
        computed.set(url, "anywhere");
      } else if (before) {
        computed.set(url, "before-activitystreams");
      }
    }
    expect(Object.fromEntries(SIGNED_CONTEXT_URLS)).toEqual(Object.fromEntries(computed));
    expect(Object.keys(preloadedContexts).filter((url) => url !== AS && !computed.has(url))).toEqual(
      expect.arrayContaining(["http://schema.org/", "https://join-lemmy.org/context.json"]),
    );
    expect(Object.keys(preloadedContexts).length - computed.size).toBe(3);
  });

  it("reads a type given as a vocabulary IRI as jsonld.js's compaction under full_context names it", async () => {
    const context = [AS, "https://w3id.org/security/v1"];
    const { readType } = (await ldSignedReading({ "@context": context }, SECOND_LAYER))!;
    const named: string[] = [];
    for (const iri of new Set(ACTIVITY_VOCABULARY.values())) {
      if (iri.startsWith("@")) {
        continue;
      }
      const given = iri.startsWith(`${AS}#`) ? [iri, `as:${iri.slice(AS.length + 1)}`] : [iri];
      for (const type of given) {
        const expanded = await jsonld.expand({ "@context": context, type }, options);
        const compacted = (await jsonld.compact(expanded, { "@context": fullContext }, options)).type as string;
        expect(readType(type), type).toBe(isName(compacted) ? compacted : type);
        if (isName(compacted)) {
          named.push(compacted);
        }
      }
    }
    expect(named).toEqual(expect.arrayContaining(["Follow", "Like", "Undo", "Reject", "Block", "Delete", "Note"]));
    expect(named).toContain("QuoteRequest");
  });

  // A name only full_context defines is read as the blank node's name its compaction writes (`_:QuoteRequest`).
  it("names each member and type as jsonld.js's compaction under full_context names it", async () => {
    const base = new Set([AS, "https://w3id.org/security/v1"].flatMap((url) => Object.keys(definitions(url))));
    const names = [
      ...new Set(
        fullContext.flatMap((entry) => Object.keys(typeof entry === "string" ? definitions(entry) : (entry as Json))),
      ),
    ].filter((name) => isName(name) && !base.has(name));
    expect(names).toEqual(expect.arrayContaining(["QuoteRequest", "Hashtag", "Emoji", "PropertyValue", "sensitive"]));
    const tested = [...names, "quoteUrl", "kopjeUndefined"];
    const lists = fullContext.flatMap((entry) =>
      Object.entries(typeof entry === "string" ? definitions(entry) : (entry as Json)).flatMap(([name, definition]) =>
        names.includes(name) && (definition as Json | null)?.["@container"] === "@list" ? [name] : [],
      ),
    );
    expect(lists).toEqual(["focalPoint"]);
    let renamed = 0;
    for (const context of [
      [AS, "https://w3id.org/security/v1"],
      [AS, "https://w3id.org/security/v1", extension],
    ]) {
      const body = {
        "@context": context,
        id: "https://mastodon.example/users/bob/activities/1",
        type: "Create",
        actor: "https://mastodon.example/users/bob",
        object: {
          id: "https://mastodon.example/users/bob/statuses/1",
          summaryMap: { value: "v", quote: "q", toot: "t" },
          ...Object.fromEntries(
            tested.map((name) => [name, name === "focalPoint" ? [0.5, -0.5] : "https://mastodon.example/value"]),
          ),
        },
        tag: tested.filter((name) => name !== "focalPoint").map((name) => ({ type: name })),
      };
      const compacted = (await jsonld.compact(
        await jsonld.expand(body, options),
        { "@context": fullContext },
        options,
      )) as Json;
      const read = (await ldSignedReading({ ...body, signature: { type: "RsaSignature2017" } }, SECOND_LAYER))!.body;
      const keys = (json: Json) => Object.keys(json.object as Json).toSorted();
      const types = (json: Json) => (json.tag as Json[]).map((tag) => tag.type);
      expect(keys(read), JSON.stringify(context)).toEqual(keys(compacted));
      expect(types(read), JSON.stringify(context)).toEqual(types(compacted));
      expect((read.object as Json).summaryMap).toEqual((compacted.object as Json).summaryMap);
      renamed += types(read).filter((type) => String(type).startsWith("_:")).length;
    }
    expect(renamed).toBeGreaterThan(names.length);
  });

  it("holds a name's values only where jsonld.js's compaction under full_context writes them under it", async () => {
    const names = [
      ...new Set(
        fullContext.flatMap((entry) => Object.keys(typeof entry === "string" ? definitions(entry) : (entry as Json))),
      ),
    ].filter((name) => isName(name) && name !== "id" && name !== "type");
    const shapes: [string, unknown][] = [
      ["an IRI", "https://mastodon.example/value"],
      ["a text", "text"],
      ["true", true],
      ["a number", 5],
      ["a node", { id: "https://mastodon.example/node" }],
      ["a blank node", { name: "node" }],
      ["a language map", { en: "text" }],
      ["an empty language map", { en: null }],
      ["an IRI and true", ["https://mastodon.example/value", true]],
      ["a number and a node", [5, { id: "https://mastodon.example/node" }]],
    ];
    const kept = new Map<string, number>();
    for (const [shape, value] of shapes) {
      for (const name of names) {
        const body = {
          "@context": fullContext,
          id: "https://mastodon.example/users/bob/activities/1",
          type: "Create",
          actor: "https://mastodon.example/users/bob",
          object: { id: "https://mastodon.example/users/bob/statuses/1", [name]: value },
        };
        const compacted = (await jsonld.compact(
          await jsonld.expand(body, options),
          { "@context": fullContext },
          options,
        )) as Json;
        const read = (
          (await ldSignedReading({ ...body, signature: { type: "RsaSignature2017" } }, SECOND_LAYER))!.body
            .object as Json
        )[name];
        const written = (compacted.object as Json)[name];
        const values = (v: unknown) => (v === undefined ? 0 : [v].flat(Infinity).filter((x) => x !== null).length);
        expect(read === undefined, `${name} given ${shape}`).toBe(written === undefined);
        expect(values(read), `${name} given ${shape}`).toBe(values(written));
        kept.set(shape, (kept.get(shape) ?? 0) + (read === undefined ? 0 : 1));
      }
    }
    for (const [shape, count] of kept) {
      expect(count, shape).toBeGreaterThan(0);
    }
    expect(kept.get("true")).toBeLessThan(names.length);
    expect(kept.get("a node")).toBeLessThan(names.length);
  });

  // A type's own context gives a node's members their meaning; a member is read where the body's context and
  // full_context's mean the same by it.
  it("names a typed node's members as jsonld.js's compaction under full_context names them", async () => {
    const proof = {
      type: "DataIntegrityProof",
      cryptosuite: "eddsa-jcs-2022",
      proofPurpose: "assertionMethod",
      proofValue: "z3placeholder",
      verificationMethod: "https://mastodon.example/users/bob#key",
      created: "2026-11-16T12:00:00Z",
      name: "proof",
    };
    const key = {
      id: "https://mastodon.example/users/bob#key",
      type: "Multikey",
      controller: "https://mastodon.example/users/bob",
      publicKeyMultibase: "z6Mkplaceholder",
      expires: "2027-01-01T00:00:00Z",
      name: "key",
    };
    let renamed = 0;
    for (const context of [
      [AS, "https://w3id.org/security/v1", "https://w3id.org/security/data-integrity/v2"],
      [AS, "https://w3id.org/security/v1", "https://w3id.org/security/data-integrity/v1"],
      [AS, "https://w3id.org/security/v1", "https://w3id.org/security/multikey/v1"],
      [AS, "https://w3id.org/security/v1", "https://www.w3.org/ns/cid/v1"],
    ]) {
      const body = {
        "@context": context,
        id: "https://mastodon.example/users/bob/activities/1",
        type: "Update",
        actor: "https://mastodon.example/users/bob",
        object: { id: "https://mastodon.example/users/bob", type: "Person", assertionMethod: key, tag: [proof] },
      };
      const compacted = (await jsonld.compact(
        await jsonld.expand(body, options),
        { "@context": fullContext },
        options,
      )) as Json;
      const read = (await ldSignedReading({ ...body, signature: { type: "RsaSignature2017" } }, SECOND_LAYER))!.body
        .object as Json;
      const nodeNamed = (object: Json, name: string) =>
        Object.values(object)
          .flat()
          .find((value) => isObject(value) && (value as Json).name === name) as Json;
      const names = (node: Json) => Object.keys(node).filter(isName).toSorted();
      for (const name of ["proof", "key"]) {
        const ours = nodeNamed(read, name);
        expect(names(ours), `${name} ${JSON.stringify(context)}`).toEqual(
          names(nodeNamed(compacted.object as Json, name)),
        );
        renamed += Object.keys(ours).filter((key) => key.startsWith("_:")).length;
      }
    }
    expect(renamed).toBeGreaterThan(0);
  });

  // A name the body's contexts define otherwise than full_context: Kopje reads none of them but `sensitive`, as true,
  // and marks a status sensitive as Mastodon does.
  it("reads no member its context defines otherwise, where jsonld.js's compaction may still write one", async () => {
    const base = new Set([AS, "https://w3id.org/security/v1"].flatMap((url) => Object.keys(definitions(url))));
    const flippable = Object.keys(extension).filter(
      (name) => isName(name) && !base.has(name) && !MASTODON_PREFIXES.includes(name) && name !== "focalPoint",
    );
    const flipped = Object.fromEntries(
      Object.entries(extension).map(([name, definition]) => {
        if (!flippable.includes(name)) {
          return [name, definition];
        }
        const { "@id": id, "@type": type } =
          typeof definition === "string" ? { "@id": definition } : (definition as Json);
        return [name, type === "@id" ? id : { "@id": id, "@type": "@id" }];
      }),
    );
    const typedId = flippable.filter((name) => typeof flipped[name] !== "string");
    expect(typedId).toEqual(expect.arrayContaining(["sensitive", "Hashtag", "votersCount", "conversation"]));
    expect(flippable.filter((name) => !typedId.includes(name))).toEqual(
      expect.arrayContaining(["quote", "quoteAuthorization", "interactionPolicy", "featured"]),
    );
    const context = [AS, "https://w3id.org/security/v1", flipped];
    for (const [value, written] of [
      ["https://mastodon.example/value", typedId],
      [{ id: "https://mastodon.example/value" }, flippable],
    ] as const) {
      const body = {
        "@context": context,
        id: "https://mastodon.example/users/bob/activities/1",
        type: "Create",
        actor: "https://mastodon.example/users/bob",
        object: {
          id: "https://mastodon.example/users/bob/statuses/1",
          ...Object.fromEntries(flippable.map((name) => [name, value])),
        },
        tag: flippable.map((name) => ({ type: name })),
      };
      const compacted = (await jsonld.compact(
        await jsonld.expand(body, options),
        { "@context": fullContext },
        options,
      )) as Json;
      const read = (await ldSignedReading({ ...body, signature: { type: "RsaSignature2017" } }, SECOND_LAYER))!.body;
      const names = (json: Json) => Object.keys(json.object as Json).filter((name) => flippable.includes(name));
      const types = (json: Json) => (json.tag as Json[]).map((tag) => tag.type);
      expect(names(read)).toEqual(["sensitive"]);
      expect((read.object as Json).sensitive).toBe(true);
      expect(names(compacted).toSorted()).toEqual([...written].toSorted());
      expect(isObject((compacted.object as Json).sensitive)).toBe(true);
      expect(types(read)).toEqual(types(compacted));
    }
  });

  it("the rule's IRI for every inline definition in the fixtures equals jsonld.js's", async () => {
    let checked = 0;
    const bodies = [...corpus, ...forms].flatMap((entry) => {
      const { received, mastodon } = entry as { received: Json; mastodon?: Json };
      return mastodon === undefined ? [received] : [received, mastodon];
    });
    for (const body of bodies) {
      const iris = inlineDefinitionIris(body["@context"]);
      if (iris === null) {
        continue;
      }
      const active = await process(await initial(), body["@context"]);
      for (const [name, iri] of iris) {
        expect(active.mappings.get(name)?.["@id"], name).toBe(iri);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1_000);
  });
  it("FEDIFY_CONTEXT_TERMS is every inline definition @fedify/vocab writes, by name", async () => {
    const written = new Map<string, unknown[]>();
    let classes = 0;
    for (const value of Object.values(vocab)) {
      const type = value as { typeId?: unknown; prototype?: { toJsonLd?: unknown } } & (new (values: Json) => {
        toJsonLd(options: { format: "compact" }): Promise<unknown>;
      });
      if (typeof value !== "function" || type.typeId === undefined || typeof type.prototype?.toJsonLd !== "function") {
        continue;
      }
      classes++;
      const json = (await new type({}).toJsonLd({ format: "compact" })) as Json;
      for (const entry of [json["@context"]].flat()) {
        for (const [name, definition] of Object.entries((isObject(entry) ? entry : {}) as Json)) {
          const definitions = written.get(name) ?? [];
          if (!definitions.some((other) => JSON.stringify(other) === JSON.stringify(definition))) {
            written.set(name, [...definitions, definition]);
          }
        }
      }
    }
    expect(classes).toBeGreaterThan(80);
    expect(Object.fromEntries([...written].toSorted(([a], [b]) => (a < b ? -1 : 1)))).toEqual(FEDIFY_CONTEXT_TERMS);
  });

  // context-maps.json is each Mastodon release's CONTEXT_EXTENSION_MAP from 3.5.0 to 4.3.x (context-maps.rb);
  // MASTODON_CONTEXT_TERMS covers 4.4 to 5.0, and MASTODON_OLM_TERMS the olm extension.
  it("every inline definition Mastodon 3.5 to 4.3 writes is one rule (5) admits", () => {
    const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
    const sorted = (value: unknown) =>
      isObject(value)
        ? Object.fromEntries(Object.entries(value as Json).toSorted(([a], [b]) => (a < b ? -1 : 1)))
        : value;
    const olm = new Set<string>();
    const outside: string[] = [];
    for (const { releases, definitions } of contextMaps) {
      for (const [name, written] of Object.entries(definitions as Record<string, unknown[]>)) {
        for (const definition of written) {
          if ((MASTODON_CONTEXT_TERMS[name] ?? []).some((known) => same(known, definition))) {
            continue;
          }
          if ((MASTODON_OLM_TERMS[name] ?? []).some((known) => same(known, definition))) {
            olm.add(name);
          } else {
            outside.push(`${releases.join(" to ")} ${name}`);
          }
        }
      }
      const context = [
        AS,
        "https://w3id.org/security/v1",
        Object.fromEntries(
          Object.entries(definitions as Record<string, unknown[]>).map(([name, written]) => [name, written[0]]),
        ),
      ];
      const update = {
        ...(corpus.find((entry) => entry.sender === "mastodon-4.7.5" && entry.name === "Update(Person)")!
          .received as Json),
        "@context": context,
      };
      expect(ldSignedBodyReadable(update), releases.join(" to ")).toBe(true);
    }
    expect(outside).toEqual([]);
    expect([...olm].toSorted()).toEqual(
      Object.keys(MASTODON_OLM_TERMS)
        .filter((name) => name !== "toot")
        .toSorted(),
    );
  });
});

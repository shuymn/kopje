import { exportMultibaseKey, importMultibaseKey, importPem, preloadedContexts } from "@fedify/fedify";
import { describe, expect, it, vi } from "vitest";

import { railsTime } from "../src/federation/json-shapes";
import { createContextLoader, createSafeLoader, DOCUMENT_BODY_LIMIT } from "../src/federation/loader";
import {
  ACTOR_VIEW_CONTEXT,
  actorProjection,
  fetchActor,
  INBOX_URL_LIMIT,
  KEY_MULTIBASE_CHARS,
  KEY_PEM_CHARS,
  type KeyImporters,
  MAX_PUBLIC_KEYS,
} from "../src/federation/remote-actor";
import { MAX_JSON_DEPTH, MAX_JSON_NODES, withinJsonBounds } from "../src/platform/json-bounds";
import {
  bytes,
  MEMBERS_OVERHEAD,
  observeHandOff,
  PROJECTION_OVERHEAD,
  remoteLoaders,
  URI as WITNESS_URI,
  WITNESS,
} from "./actor-witness";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { GOTOSOCIAL_ACTOR, MASTODON_ACTOR, MISSKEY_ACTOR } from "./fixtures/actor-documents";
import railsTimes from "./fixtures/rails-time.json";
import { MASTODON, mastodonActor, RemoteWeb, type TestActor } from "./inbox-helpers";
import { type Acct, AS, type Setup, setup } from "./inbox-status-helpers";
import { ed25519Pair, ML_DSA_44_MULTIBASE, UNPARSEABLE_PEM } from "./key-forms-helpers";

// #1709: Fedify parses only an actor document's projection: the members Kopje reads from Fedify's object, by their
// literal spelling, under one fixed context (federation/remote-actor.ts FEDIFY_MEMBERS, actorProjection); every other
// member, in any spelling, is read from the JSON by spelling or not at all, as Mastodon 4.7 reads every member, so none
// refuses the actor (ID-1, ID-2).
// #1710: `published` among them, read as Rails casts it (federation/json-shapes.ts railsTime).

type Json = Record<string, unknown>;

// The inventory as written (FEDIFY_MEMBERS): a member the projection drops or adds fails "hands Fedify only the
// inventory".
const INVENTORY = [
  "@context",
  "id",
  "type",
  "preferredUsername",
  "inbox",
  "name",
  "summary",
  "alsoKnownAs",
  "publicKey",
  "assertionMethod",
  "owner",
  "controller",
  "publicKeyPem",
  "publicKeyMultibase",
];

const PNG = `${MASTODON}/system/avatars/spelled.png`;
const DOCUMENT = { type: "Document", mediaType: "image/png", url: PNG };

type Row = { display_name: string; note: string; avatar_url: string | null; header_url: string | null };
const row = async (t: Setup, uri: string) =>
  (await sql<Row>(t.store, "SELECT display_name, note, avatar_url, header_url FROM accounts WHERE uri = ?", uri))[0];

// The accounts a search resolution of `actor`'s URI answers, its document served as `change` makes it. The document
// is fetched, so an absence is the reading's.
async function resolved(t: Setup, actor: TestActor, change: (document: Json) => Json): Promise<string[]> {
  t.web.serve(actor.uri, change(actor.document));
  t.web.fetched.length = 0;
  const answer = await t.api<{ accounts: Acct[] }>(
    `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent(actor.uri)}`,
  );
  expect(t.web.fetched, actor.uri).toContain(actor.uri);
  return answer.body.accounts.map((a) => a.acct);
}

// The document's @context with `terms` appended.
const withTerms = (document: Json, terms: Json): unknown[] => [...(document["@context"] as unknown[]), terms];

// A member spelled other than literally: a compact IRI, the full IRI, and a term the document's own context defines.
function spellings(member: string): { key: string; context: (document: Json) => Json }[] {
  const alias = `x-${member}`;
  return [
    { key: `as:${member}`, context: () => ({}) },
    { key: `${AS}#${member}`, context: () => ({}) },
    { key: alias, context: (document) => ({ "@context": withTerms(document, { [alias]: `as:${member}` }) }) },
  ];
}

describe("members Kopje does not read from Fedify refuse no actor (#1709, ID-1)", () => {
  it("stores an actor whose icon, image, followers or following is spelled as a compact or full IRI", async () => {
    const t = await setup();
    const values: [string, unknown][] = [
      ["icon", DOCUMENT],
      ["image", DOCUMENT],
      ["followers", { type: "Document", id: `${MASTODON}/spelled/followers` }],
      ["followers", 5],
      ["following", { type: "Document", id: `${MASTODON}/spelled/following` }],
      ["following", 5],
    ];
    let n = 0;
    for (const [member, value] of values) {
      for (const spelling of spellings(member)) {
        const name = `spelled${++n}`;
        const actor = await mastodonActor(t.web, name);
        const label = `${spelling.key}: ${JSON.stringify(value)}`;
        const accounts = await resolved(t, actor, (d) => ({ ...d, ...spelling.context(d), [spelling.key]: value }));
        expect(accounts, label).toEqual([`${name}@mastodon.example`]);
        // The control: the literal icon and image, Images, are read.
        expect(await row(t, actor.uri), label).toMatchObject({
          avatar_url: (actor.document.icon as { url: string }).url,
          header_url: (actor.document.image as { url: string }).url,
        });
      }
    }
    // Spelled alone, even an Image gives no avatar or header: only the literal members are read, as Mastodon reads
    // them.
    for (const member of ["icon", "image"]) {
      for (const spelling of spellings(member)) {
        const name = `spelled${++n}`;
        const actor = await mastodonActor(t.web, name);
        const label = `${spelling.key} alone`;
        const accounts = await resolved(t, actor, (d) => {
          const { [member]: _literal, ...rest } = d;
          return { ...rest, ...spelling.context(d), [spelling.key]: { type: "Image", url: PNG } };
        });
        expect(accounts, label).toEqual([`${name}@mastodon.example`]);
        expect(await row(t, actor.uri), label).toMatchObject(
          member === "icon" ? { avatar_url: null } : { header_url: null },
        );
      }
    }
  }, 60_000);

  it("stores an actor whose other members Fedify cannot parse", async () => {
    const t = await setup();
    const loader = { ...t.web.loader, userAgent: "Kopje/test" };
    const cases: [string, Json][] = [
      ["updated", { updated: "garbage" }],
      ["endTime", { endTime: "garbage" }],
      ["duration", { duration: "garbage" }],
      ["tag", { tag: { type: "Mention", href: 5 } }],
      ["nameMap", { nameMap: { en: 5 } }],
      // #1734: the url, read from the JSON (remote-actor.ts profileUrl): a Link whose href is a number, or whose
      // nameMap holds one, refused the actor whole while Fedify read it.
      ["urlHref", { url: { type: "Link", href: 5 } }],
      ["urlNameMap", { url: { type: "Link", href: `${MASTODON}/@x`, nameMap: { en: 5 } } }],
      // movedTo, read from the JSON (collection-requests.ts namedMove): an embedded actor whose icon is not an Image
      // refused the actor whole while Fedify read it.
      ["movedTo", { movedTo: { type: "Person", id: `${MASTODON}/users/next`, icon: { type: "Document" } } }],
    ];
    for (const [name, extra] of cases) {
      const actor = await mastodonActor(t.web, name.toLowerCase());
      expect(await resolved(t, actor, (d) => ({ ...d, ...extra })), name).toEqual([
        `${name.toLowerCase()}@mastodon.example`,
      ]);
      expect((await row(t, actor.uri))?.display_name, name).toBe(actor.document.name);
      const fetched = await fetchActor(actor.uri, createSafeLoader(loader), createContextLoader(loader));
      expect(fetched.kind === "ok" ? fetched.input?.displayName : fetched.kind, name).toBe(actor.document.name);
    }
  });

  it("stores an empty name and bio for a document that gives them only as language maps", async () => {
    const t = await setup();
    const actor = await mastodonActor(t.web, "maps");
    const accounts = await resolved(t, actor, (d) => {
      const { name: _name, summary: _summary, ...rest } = d;
      return { ...rest, nameMap: { en: "Erin" }, summaryMap: { en: "<p>bio</p>" } };
    });
    expect(accounts).toEqual(["maps@mastodon.example"]);
    expect(await row(t, actor.uri)).toMatchObject({ display_name: "", note: "" });
  });
});

describe("what Fedify is handed (#1709, ID-1, ID-2)", () => {
  // Importers that count their calls and accept everything: the members a projection keeps, whatever the key.
  function counting() {
    const calls: string[] = [];
    const importers: KeyImporters = {
      pem: (material) => {
        calls.push(material);
        return Promise.resolve(null);
      },
      multibase: (material) => {
        calls.push(material);
        return Promise.resolve(null);
      },
    };
    return { importers, calls };
  }

  it("hands Fedify only the inventory", async () => {
    const { importers } = counting();
    const members = new Set<string>();
    const collect = (view: Json) => {
      for (const [key, value] of Object.entries(view)) {
        members.add(key);
        for (const entry of key === "publicKey" || key === "assertionMethod" ? (value as unknown[]) : []) {
          for (const member of typeof entry === "object" ? Object.keys(entry as Json) : []) {
            members.add(member);
          }
        }
      }
    };
    for (const [server, document] of [
      ["Mastodon", MASTODON_ACTOR],
      ["Misskey", MISSKEY_ACTOR],
      ["GoToSocial", GOTOSOCIAL_ACTOR],
    ] as [string, Json][]) {
      const view = await actorProjection(document, importers);
      expect(view["@context"], server).toBe(ACTOR_VIEW_CONTEXT);
      expect(view.id, server).toBe(document.id);
      expect(Object.keys(document).length, server).toBeGreaterThan(Object.keys(view).length);
      collect(view);
    }
    // A Fedify actor's Multikey, and a standalone key document.
    const owner = "https://fedify.example/users/a";
    collect(
      await actorProjection(
        {
          "@context": [AS, "https://w3id.org/security/v1"],
          id: owner,
          type: "Person",
          assertionMethod: { id: `${owner}#m`, type: "Multikey", controller: owner, publicKeyMultibase: "z" },
        },
        importers,
      ),
    );
    const key = { "@context": "https://w3id.org/security/v1", id: `${owner}#k`, owner, publicKeyPem: "pem" };
    collect(await actorProjection(key, importers));
    expect([...members].toSorted()).toEqual(INVENTORY.toSorted());
  });

  // C1a: every member in each shape it is read in, as spelled.
  it("projects every accepted member as spelled", async () => {
    const { importers } = counting();
    const id = "https://a.example/users/a";
    const document = {
      "@context": [AS, "https://a.example/litepub.jsonld", { "@language": "und", publicKey: "as:alsoKnownAs" }],
      "@id": "https://a.example/other",
      id,
      type: ["Hashtag", `${AS}#Person`],
      preferredUsername: "a",
      name: ["Alice", null, "Second"],
      summary: null,
      inbox: [{ id: `${id}/inbox`, type: "OrderedCollection" }, "https://a.example/other-inbox"],
      outbox: `${id}/outbox`,
      alsoKnownAs: ["https://b.example/b", { id: "https://c.example/c", type: "Person" }, "/relative", null, 5],
      publicKey: [
        `${id}#reference`,
        null,
        { "@context": "https://w3id.org/security/v1", id: `${id}#main`, owner: id, publicKeyPem: "pem", extra: 1 },
        {
          "@context": { pem: "sec:publicKeyPem", owner: "as:attributedTo" },
          id: `${id}#nested`,
          type: "Document",
          owner: id,
          publicKeyPem: "pem2",
        },
      ],
      assertionMethod: {
        "@context": "https://w3id.org/security/multikey/v1",
        id: `${id}#multikey`,
        type: ["sec:Multikey"],
        controller: id,
        publicKeyMultibase: "z",
        revoked: "never",
      },
      "as:icon": "x",
    };
    const copy = structuredClone(document);
    const view = await actorProjection(document, importers);
    expect(view).toEqual({
      "@context": ACTOR_VIEW_CONTEXT,
      id,
      type: "Person",
      preferredUsername: "a",
      inbox: `${id}/inbox`,
      name: ["Alice", "Second"],
      alsoKnownAs: ["https://b.example/b", "https://c.example/c"],
      publicKey: [
        `${id}#reference`,
        { id: `${id}#main`, type: "Key", owner: id, publicKeyPem: "pem" },
        { id: `${id}#nested`, type: "Key", owner: id, publicKeyPem: "pem2" },
      ],
      assertionMethod: [{ id: `${id}#multikey`, type: "Multikey", controller: id, publicKeyMultibase: "z" }],
    });
    // The document is not changed, and nothing of it is shared.
    expect(document).toEqual(copy);
    expect(view.alsoKnownAs).not.toBe(document.alsoKnownAs);
    // Each actor type in its three spellings.
    for (const name of ["Person", "Service"]) {
      for (const type of [name, `as:${name}`, `${AS}#${name}`]) {
        expect((await actorProjection({ ...document, type }, importers)).type, type).toBe(name);
      }
    }
  });

  // C1b: what Mastodon's reading refuses (§3.4 rows 5, 7, 12), and what is past the bounds or names no IRI.
  const deep = (depth: number): unknown => (depth === 0 ? "x" : [deep(depth - 1)]);
  const ACTOR = { "@context": [AS], id: "https://a.example/u", type: "Person", inbox: "https://a.example/u/inbox" };
  it.each<[string, Json]>([
    ["a name holding a Document", { ...ACTOR, name: { type: "Document", url: "https://a.example/a.png" } }],
    ["a summary holding a Document", { ...ACTOR, summary: { type: "Document" } }],
    ["a name as a value object", { ...ACTOR, name: { "@value": "Alice", "@language": "en" } }],
    ["a name as a language map", { ...ACTOR, name: { en: "Alice" } }],
    ["a name as a number", { ...ACTOR, name: 5 }],
    ["a summary array holding an object", { ...ACTOR, summary: ["a", { "@value": "b" }] }],
    ["a root context without ActivityStreams", { ...ACTOR, "@context": ["https://a.example/litepub.jsonld"] }],
    ["no root context", { id: ACTOR.id, type: "Person" }],
    ["an id that is no IRI", { ...ACTOR, id: "/u" }],
    ["an id as an object", { ...ACTOR, id: { id: ACTOR.id } }],
    ["a document past the depth bound", { ...ACTOR, filler: deep(MAX_JSON_DEPTH) }],
    ["a document past the value bound", { ...ACTOR, filler: Array.from({ length: MAX_JSON_NODES }, () => 0) }],
    ["no type", { ...ACTOR, type: undefined }],
    ["a type of no actor or key", { ...ACTOR, type: "Note" }],
  ])("refuses each shape Mastodon's reading refuses: %s", async (_, document) => {
    // The control: the same document without the change is read.
    expect((await actorProjection(ACTOR)).id).toBe(ACTOR.id);
    expect(await actorProjection(document)).toEqual({});
  });

  // C2: ACTOR_VIEW_CONTEXT applies only what Kopje defines, with no relative IRI resolved.
  it("names only preloaded contexts, defines no scoped context, and sets no base", () => {
    const [as, security, inline] = ACTOR_VIEW_CONTEXT;
    for (const url of [as, security]) {
      expect(Object.hasOwn(preloadedContexts, url), url).toBe(true);
    }
    expect(ACTOR_VIEW_CONTEXT).toHaveLength(3);
    expect(inline["@base"]).toBeNull();
    const walk = (value: unknown): string[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([key, inner]) => [key, ...walk(inner)])
        : [];
    const keys = walk(inline);
    for (const keyword of ["@context", "@propagate", "@import", "@protected", "@vocab"]) {
      expect(keys, keyword).not.toContain(keyword);
    }
  });

  // §3.4: each changed outcome, as the projection reads it.
  it("reads the members as spelled, as Mastodon reads them", async () => {
    const { importers } = counting();
    const id = "https://a.example/u";
    const base = { "@context": [AS, "https://w3id.org/security/v1"], id, type: "Person" };
    const project = async (extra: Json) => actorProjection({ ...base, ...extra }, importers);
    // Row 3: a relative or non-http(s) inbox is left out, the actor kept.
    for (const inbox of [
      "/inbox",
      "inbox",
      "ftp://a.example/inbox",
      [null],
      { type: "Collection" },
      // No host as written, where the URL parser would take the path's first segment for one (Addressable reads none).
      "https:///a.example/inbox",
      "https://user@/a.example/inbox",
      "http://:443/inbox",
    ]) {
      const view = await project({ inbox });
      expect(view.id, JSON.stringify(inbox)).toBe(id);
      expect(view.inbox, JSON.stringify(inbox)).toBeUndefined();
    }
    // Row 8: null text is none; false text is none; a text array keeps its strings.
    expect(await project({ name: null, summary: false, preferredUsername: null })).toEqual({
      "@context": ACTOR_VIEW_CONTEXT,
      id,
      type: "Person",
    });
    expect((await project({ name: ["A", "B"] })).name).toEqual(["A", "B"]);
    expect((await project({ name: [null] })).name).toBeUndefined();
    // A preferredUsername in another shape is none, and the actor kept (claimedHandle reads webfinger then).
    const tagged = await project({ preferredUsername: { "@value": "a", "@language": "en" } });
    expect([tagged.id, tagged.preferredUsername]).toEqual([id, undefined]);
    // Row 9: an embedded legacy key with no literal owner, an {"id"} owner, or another actor's.
    const key = { id: `${id}#k`, publicKeyPem: "pem" };
    for (const owner of [undefined, { id }, "https://b.example/u", `${id}/`]) {
      expect((await project({ publicKey: { ...key, owner } })).publicKey, JSON.stringify(owner)).toEqual([]);
    }
    // An owner given only through a nested context's alias is no owner: no context the document supplies is applied.
    const aliased = { "@context": { owns: "sec:owner" }, ...key, owns: id };
    expect((await project({ publicKey: aliased })).publicKey).toEqual([]);
    expect((await project({ publicKey: { ...aliased, owner: id } })).publicKey).toEqual([
      { id: `${id}#k`, type: "Key", owner: id, publicKeyPem: "pem" },
    ]);
    // Row 9 for a Multikey: its controller literally the actor, and typed Multikey.
    const multikey = { id: `${id}#m`, type: "Multikey", controller: id, publicKeyMultibase: "z" };
    expect((await project({ assertionMethod: [{ ...multikey, controller: { id } }] })).assertionMethod).toEqual([]);
    expect((await project({ assertionMethod: [{ ...multikey, type: "Key" }] })).assertionMethod).toEqual([]);
    // Row 14: a legacy key's type is not read.
    expect((await project({ publicKey: { ...key, owner: id, type: "Document" } })).publicKey).toEqual([
      { id: `${id}#k`, type: "Key", owner: id, publicKeyPem: "pem" },
    ]);
    // Row 15: key material that is not one string is left out.
    for (const material of [["pem"], { "@value": "pem" }, 5]) {
      expect((await project({ publicKey: { ...key, owner: id, publicKeyPem: material } })).publicKey).toEqual([]);
      expect(
        (await project({ assertionMethod: { ...multikey, publicKeyMultibase: material } })).assertionMethod,
      ).toEqual([]);
    }
    // Row 16: assertionMethod is read whatever the root context defines.
    expect((await project({ assertionMethod: multikey })).assertionMethod).toEqual([multikey]);
    // An entry with no IRI id, and an object of id alone, are left out (Mastodon skips a Hash without its owner).
    expect((await project({ publicKey: [{ ...key, owner: id, id: "#k" }, { id: `${id}#k` }] })).publicKey).toEqual([]);
    // D-7: a relative reference is left out.
    expect((await project({ publicKey: ["#k", `${id}#k`] })).publicKey).toEqual([`${id}#k`]);
  });

  // A preferredUsername in a shape the projection does not keep is none, and the handle is read from webfinger, as
  // Mastodon reads it.
  it("reads the handle from webfinger when preferredUsername is a value object", async () => {
    const web = new RemoteWeb();
    const uri = `${MASTODON}/users/tagged`;
    const loader = { ...web.loader, userAgent: "Kopje/test" };
    const read = async (extra: Json) => {
      web.serve(uri, { "@context": [AS], id: uri, type: "Person", inbox: `${uri}/inbox`, ...extra });
      const fetched = await fetchActor(uri, createSafeLoader(loader), createContextLoader(loader));
      return fetched.kind === "ok" ? fetched.input?.claim : fetched.kind;
    };
    const tagged = { preferredUsername: { "@value": "tagged", "@language": "en" } };
    expect(await read({ ...tagged, webfinger: "acct:tagged@mastodon.example" })).toEqual({
      username: "tagged",
      domain: "mastodon.example",
    });
    // Without webfinger, no handle: the actor is none to store.
    expect(await read(tagged)).toBeUndefined();
  });

  // Rows 19-21 and the amendments: a standalone key document, as Mastodon's FetchRemoteKeyService admits one.
  it("reads a standalone legacy key as Mastodon admits it", async () => {
    const { importers } = counting();
    const owner = "https://a.example/u";
    const key = { id: `${owner}#k`, owner, publicKeyPem: "pem" };
    const read = { "@context": ACTOR_VIEW_CONTEXT, id: `${owner}#k`, type: "Key", owner, publicKeyPem: "pem" };
    const cases: [string, Json, boolean][] = [
      ["ActivityStreams, typed Key", { "@context": AS, ...key, type: "Key" }, true],
      ["security/v1, untyped", { "@context": "https://w3id.org/security/v1", ...key }, true],
      ["security/v1, typed Document", { "@context": "https://w3id.org/security/v1", ...key, type: "Document" }, true],
      ["an owner as an object", { "@context": AS, ...key, owner: { id: owner } }, true],
      ["Multikey and CryptographicKey", { "@context": AS, ...key, type: ["Multikey", "CryptographicKey"] }, true],
      ["CryptographicKey and Multikey", { "@context": AS, ...key, type: ["CryptographicKey", "sec:Multikey"] }, true],
      ["another context", { "@context": "https://w3id.org/identity/v1", ...key }, false],
      ["security/v1 without an owner", { "@context": "https://w3id.org/security/v1", ...key, owner: undefined }, false],
      ["a relative owner", { "@context": AS, ...key, owner: "/u" }, false],
      ["a Multikey alone", { "@context": AS, ...key, type: "Multikey" }, false],
      [
        "a Multikey of its own",
        {
          "@context": "https://w3id.org/security/multikey/v1",
          id: `${owner}#m`,
          type: "Multikey",
          controller: owner,
          publicKeyMultibase: "z",
        },
        false,
      ],
      ["no PEM", { "@context": AS, ...key, publicKeyPem: undefined }, false],
    ];
    for (const [label, document, admitted] of cases) {
      expect(await actorProjection(document, importers), label).toEqual(admitted ? read : {});
    }
  });

  // C8, C11, row 17, row 18 (ID-1, RES-6): the first MAX_PUBLIC_KEYS entries of each property, nulls and references
  // counted, each imported once only within its length limit.
  it("imports the first MAX_PUBLIC_KEYS entries of each property, in document order, within their length limits", async () => {
    const pem = (await mastodonActor(new RemoteWeb(), "dave")).pem;
    const multibase = await exportMultibaseKey((await ed25519Pair()).publicKey);
    const id = "https://a.example/u";
    // Twelve of each: the third unimportable, the eleventh and twelfth valid.
    const legacy = (i: number) => ({ id: `${id}#k${i}`, owner: id, publicKeyPem: i === 2 ? UNPARSEABLE_PEM : pem });
    const multi = (i: number) => ({
      id: `${id}#m${i}`,
      type: "Multikey",
      controller: id,
      publicKeyMultibase: i === 2 ? ML_DSA_44_MULTIBASE : multibase,
    });
    const twelve = <T>(entry: (i: number) => T) => Array.from({ length: MAX_PUBLIC_KEYS + 2 }, (_, i) => entry(i));
    const document = {
      "@context": ["https://a.example/litepub.jsonld", AS],
      id,
      type: "Person",
      publicKey: twelve(legacy),
      assertionMethod: twelve(multi),
    };
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    try {
      const view = await actorProjection(document);
      const ids = (entries: unknown) => (entries as Json[]).map((entry) => entry.id);
      const kept = (prefix: string) =>
        Array.from({ length: MAX_PUBLIC_KEYS }, (_, i) => `${id}#${prefix}${i}`).filter((_, i) => i !== 2);
      expect(ids(view.publicKey)).toEqual(kept("k"));
      expect(ids(view.assertionMethod)).toEqual(kept("m"));
      // Each of the first ten entries was tried once, and no later one: at most 2 × MAX_PUBLIC_KEYS imports.
      expect(importKey.mock.calls.length).toBeLessThanOrEqual(2 * MAX_PUBLIC_KEYS);
    } finally {
      importKey.mockRestore();
    }
    const { importers, calls } = counting();
    await actorProjection(document, importers);
    expect(calls).toEqual([
      ...twelve(legacy)
        .slice(0, MAX_PUBLIC_KEYS)
        .map((entry) => entry.publicKeyPem),
      ...twelve(multi)
        .slice(0, MAX_PUBLIC_KEYS)
        .map((entry) => entry.publicKeyMultibase),
    ]);
    // Nulls and references are counted among the first ten.
    const counted = counting();
    const filled = [
      null,
      ...Array.from({ length: MAX_PUBLIC_KEYS - 2 }, (_, i) => `${id}#r${i}`),
      legacy(0),
      legacy(1),
    ];
    const view = await actorProjection(
      { ...document, publicKey: filled, assertionMethod: undefined },
      counted.importers,
    );
    expect((view.publicKey as unknown[]).at(-1)).toEqual({ ...legacy(0), type: "Key" });
    expect(counted.calls).toEqual([pem]);
  });

  it("leaves out key material past its length limit before importing it, embedded and standalone", async () => {
    const id = "https://a.example/u";
    const pem = (length: number) =>
      `-----BEGIN PUBLIC KEY-----\n${"A".repeat(length - 53)}\n-----END PUBLIC KEY-----\n`;
    expect(pem(KEY_PEM_CHARS)).toHaveLength(KEY_PEM_CHARS);
    const multibase = (length: number) => `z${"2".repeat(length - 1)}`;
    for (const [length, imported] of [
      [KEY_PEM_CHARS, 1],
      [KEY_PEM_CHARS + 1, 0],
    ] as const) {
      const { importers, calls } = counting();
      const key = { id: `${id}#k`, owner: id, publicKeyPem: pem(length) };
      await actorProjection({ "@context": AS, id, type: "Person", publicKey: key }, importers);
      await actorProjection({ "@context": AS, ...key }, importers);
      expect(calls, String(length)).toHaveLength(2 * imported);
    }
    for (const [length, imported] of [
      [KEY_MULTIBASE_CHARS, 1],
      [KEY_MULTIBASE_CHARS + 1, 0],
    ] as const) {
      const { importers, calls } = counting();
      const multikey = { id: `${id}#m`, type: "Multikey", controller: id, publicKeyMultibase: multibase(length) };
      await actorProjection({ "@context": AS, id, type: "Person", assertionMethod: multikey }, importers);
      expect(calls, String(length)).toHaveLength(imported);
    }
  });

  // Rows 5, 6 and 14 through a resolution: a member Kopje reads in a shape Mastodon's save refuses refuses the actor,
  // and a member read by its spelling only, whatever the context maps it to, is read so.
  it("refuses an actor whose text member is an object, and reads a key whatever its type", async () => {
    const t = await setup();
    const refused: [string, (document: Json) => Json][] = [
      ["name holding a Document", (d) => ({ ...d, name: DOCUMENT })],
      ["name mapped to icon's IRI", (d) => ({ ...d, "@context": withTerms(d, { name: "as:icon" }), name: DOCUMENT })],
    ];
    for (const [i, [label, change]] of refused.entries()) {
      const actor = await mastodonActor(t.web, `refused${i}`);
      expect(await resolved(t, actor, change), label).toEqual([]);
      expect(await row(t, actor.uri), label).toBeUndefined();
    }
    const typed = await mastodonActor(t.web, "typed");
    const typedDocument = (d: Json) => ({ ...d, publicKey: { ...(d.publicKey as Json), type: "Document" } });
    expect(await resolved(t, typed, typedDocument)).toEqual(["typed@mastodon.example"]);
    expect(await sql(t.store, "SELECT key_id FROM remote_keys WHERE key_id = ?", typed.keyId)).toEqual([
      { key_id: typed.keyId },
    ]);
  });
});

// RES-2: reading an actor document Kopje fetches is bounded by the document's own bounds (actorProjection): no context
// it names is applied or loaded, relative IRIs are left out, key material is checked against its length limit before
// it is imported, and the projection's bytes and imports are bounded by the document's. Each case reads a complete
// body within DOCUMENT_BODY_LIMIT and the JSON bounds through the production loaders, twice (a fresh budget each time,
// one Store whose context cache persists), and times the read alone; GENEROUS_MS is a regression threshold, not a
// statement about production CPU.
describe("RES-2: reads an actor document at the JSON and body bounds within a generous time", () => {
  const GENEROUS_MS = 1_000;

  const loaders = remoteLoaders;

  // Fedify's importers, counted.
  function countedImporters() {
    let calls = 0;
    const importers: KeyImporters = {
      pem: (material) => {
        calls++;
        return importPem(material);
      },
      multibase: (material) => {
        calls++;
        return importMultibaseKey(material);
      },
    };
    return { importers, calls: () => calls };
  }

  it.each(Object.keys(WITNESS))("reads %s", { timeout: 60_000 }, async (name) => {
    const witness = WITNESS[name]!();
    expect(bytes(witness.raw)).toBeLessThanOrEqual(DOCUMENT_BODY_LIMIT);
    const web = new RemoteWeb();
    web.serveRaw(WITNESS_URI, witness.raw);
    for (const [url, context] of Object.entries(witness.contexts ?? {})) {
      expect(withinJsonBounds(context)).toBe(true);
      web.serve(url, context, "application/ld+json");
    }
    const make = await loaders(web);
    for (const run of ["first", "warm"]) {
      const l = make();
      const loaded = await l.document(WITNESS_URI);
      expect(withinJsonBounds(loaded.document), run).toBe(true);
      // What readActor hands Fedify, and every key import the read makes (the projection's and Fedify's).
      const handed = observeHandOff();
      const importKey = vi.spyOn(crypto.subtle, "importKey");
      const started = performance.now();
      let fetched: Awaited<ReturnType<typeof fetchActor>>;
      let imported: number;
      try {
        fetched = await fetchActor(WITNESS_URI, l.document, l.context);
      } finally {
        imported = importKey.mock.calls.length;
        handed.stop();
        importKey.mockRestore();
      }
      const elapsed = performance.now() - started;
      expect(elapsed, run).toBeLessThan(GENEROUS_MS);
      expect(handed.seen, run).toEqual([
        { path: "readActor", url: WITNESS_URI, document: await actorProjection(loaded.document), contextUrl: null },
      ]);
      if (run === "warm" && witness.subtle !== undefined) {
        expect(imported, run).toBe(witness.subtle);
      }
      expect(fetched.kind, run).toBe("ok");
      if (fetched.kind !== "ok") {
        return;
      }
      expect(fetched.input?.keys.length, run).toBe(witness.keys);
      expect(fetched.actor.aliasIds.length, run).toBe(witness.aliases ?? 0);
      if (witness.inbox !== undefined) {
        expect(fetched.input?.inboxUrl, run).toBe(witness.inbox);
      }
      if (witness.text !== undefined) {
        expect([fetched.input?.displayName, fetched.input?.note], run).toEqual(witness.text);
      }
    }
    // Only the document was fetched, once per read: no context it names.
    expect(web.fetched).toEqual([WITNESS_URI, WITNESS_URI]);
    // C11: the projection's bytes and the importer calls it makes.
    const counted = countedImporters();
    const document = (await make().document(WITNESS_URI)).document;
    const projection = await actorProjection(document, counted.importers);
    expect(projection.id).toBe(WITNESS_URI);
    expect(bytes(JSON.stringify(projection))).toBeLessThanOrEqual(3 * bytes(witness.raw) + PROJECTION_OVERHEAD);
    expect(counted.calls()).toBeLessThanOrEqual(2 * MAX_PUBLIC_KEYS);
    if (witness.imports !== undefined) {
      expect(counted.calls()).toBe(witness.imports);
    }
  });

  // The byte bound where it is nearest: bytes that are not UTF-8 read as U+FFFD, three bytes each.
  it("holds the projection of text that is not UTF-8 near three times the body", async () => {
    const witness = WITNESS["text of bytes that are not UTF-8 at the body limit"]!();
    const document = JSON.parse(new TextDecoder().decode(witness.raw as Uint8Array)) as Json;
    const projected = bytes(JSON.stringify(await actorProjection(document)));
    expect(projected).toBeGreaterThan(2.99 * DOCUMENT_BODY_LIMIT);
    expect(projected).toBeLessThanOrEqual(3 * DOCUMENT_BODY_LIMIT + PROJECTION_OVERHEAD);
  });

  // The inbox is charged apart (PROJECTION_OVERHEAD): the URL parser may write it longer than the document does.
  it("holds the projection of an inbox the URL parser writes percent-encoded", async () => {
    const written = `${WITNESS_URI}/inbox/${"é ".repeat(200)}`;
    const document = { "@context": AS, id: WITNESS_URI, type: "Person", inbox: written };
    const projection = await actorProjection(document);
    expect(projection.inbox).toBe(new URL(written).href);
    expect((projection.inbox as string).length).toBeGreaterThan(bytes(written));
    expect((projection.inbox as string).length).toBeLessThanOrEqual(INBOX_URL_LIMIT);
    expect(bytes(JSON.stringify(projection))).toBeLessThanOrEqual(
      3 * bytes(JSON.stringify(document)) + PROJECTION_OVERHEAD,
    );
  });

  // The inbox is the one member the projection may write longer than three times its bytes in the body: a byte that is
  // not UTF-8 reads as U+FFFD, which the URL parser writes as nine bytes (%EF%BF%BD). PROJECTION_OVERHEAD charges it
  // apart, at its limit.
  it("charges an inbox the URL parser writes past three times its bytes apart", async () => {
    const web = new RemoteWeb();
    const count = 200;
    const head = new TextEncoder().encode(
      `{"@context":"${AS}","id":"${WITNESS_URI}","type":"Person","preferredUsername":"bob","inbox":"${WITNESS_URI}/`,
    );
    const tail = new TextEncoder().encode('"}');
    const raw = new Uint8Array([...head, ...new Uint8Array(count).fill(0xff), ...tail]);
    web.serveRaw(WITNESS_URI, raw);
    const l = (await loaders(web))();
    const document = (await l.document(WITNESS_URI)).document;
    const projection = await actorProjection(document);
    const inbox = projection.inbox as string;
    const written = bytes(`${WITNESS_URI}/`) + count;
    expect(inbox).toBe(`${WITNESS_URI}/${"%EF%BF%BD".repeat(count)}`);
    expect(inbox.length).toBeGreaterThan(3 * written);
    expect(inbox.length).toBeLessThanOrEqual(INBOX_URL_LIMIT);
    // Charged apart: the rest within three times the body's other bytes and the members' overhead, the inbox whole.
    const inboxBytes = written + 2;
    expect(bytes(JSON.stringify({ ...projection, inbox: "" }))).toBeLessThanOrEqual(
      3 * (raw.byteLength - inboxBytes) + MEMBERS_OVERHEAD,
    );
    expect(bytes(JSON.stringify(projection))).toBeLessThanOrEqual(3 * raw.byteLength + PROJECTION_OVERHEAD);
    const fetched = await fetchActor(WITNESS_URI, l.document, l.context);
    expect(fetched.kind === "ok" ? fetched.input?.inboxUrl : fetched.kind).toBe(inbox);
  });

  // Row 3: the inbox's written host as Addressable 2.9.2 reads it (remote-actor.ts addressableHost), each refused form
  // beside a valid one of the same shape.
  it.each<[string, string, string | undefined]>([
    ["a host", "https://a.example/inbox", "https://a.example/inbox"],
    ["no host", "https:///a.example/inbox", undefined],
    ["a port", "https://a.example:8443/inbox", "https://a.example:8443/inbox"],
    ["a port that is not digits", "https://a.example:x/inbox", undefined],
    ["an empty port", "https://a.example:/inbox", "https://a.example/inbox"],
    ["userinfo", "https://user:pass@a.example/inbox", "https://user:pass@a.example/inbox"],
    ["userinfo and no host", "https://user@/a.example/inbox", undefined],
    ["an IPv6 literal", "https://[2001:db8::1]:8443/inbox", "https://[2001:db8::1]:8443/inbox"],
    ["an IPv6 literal holding a space", "https://[2001:db8:: 1]/inbox", undefined],
    ["an IDN", "https://例え.example/inbox", "https://xn--r8jz45g.example/inbox"],
    ["an IDN holding an ideographic space", "https://例\u3000え.example/inbox", undefined],
    ["a backslash", "https://\\a.example/inbox", undefined],
    ["a tab", "https://a.\texample/inbox", undefined],
    ["a space", "https://a. example/inbox", undefined],
    ["a quote", 'https://a"b.example/inbox', undefined],
    ["an angle bracket", "https://a<b.example/inbox", undefined],
  ])("reads an inbox whose written authority holds %s as Addressable does", async (_name, inbox, href) => {
    const document = { "@context": AS, id: WITNESS_URI, type: "Person", preferredUsername: "bob", inbox };
    const projection = await actorProjection(document);
    expect(projection.id).toBe(WITNESS_URI);
    expect(projection.inbox).toBe(href);
  });

  // D-3: a name given as an array of strings is stored as its first, as Fedify reads it.
  it("stores a name given as an array of strings as its first", async () => {
    const web = new RemoteWeb();
    web.serve(WITNESS_URI, {
      "@context": AS,
      id: WITNESS_URI,
      type: "Person",
      preferredUsername: "bob",
      inbox: `${WITNESS_URI}/inbox`,
      name: ["First", "Second"],
      summary: [null, "<p>bio</p>"],
    });
    const l = (await loaders(web))();
    const fetched = await fetchActor(WITNESS_URI, l.document, l.context);
    expect(fetched.kind === "ok" ? [fetched.input?.displayName, fetched.input?.note] : fetched.kind).toEqual([
      "First",
      "<p>bio</p>",
    ]);
  });

  // C13: the inbox limit applies to the parsed href (projectedInbox, read by actorProjection and remoteActorInput).
  it("applies the inbox limit to the parsed href", async () => {
    const web = new RemoteWeb();
    const read = async (inbox: string) => {
      web.serve(WITNESS_URI, { "@context": AS, id: WITNESS_URI, type: "Person", preferredUsername: "bob", inbox });
      const l = (await loaders(web))();
      return fetchActor(WITNESS_URI, l.document, l.context);
    };
    const over = `${WITNESS_URI}/${"i".repeat(INBOX_URL_LIMIT)}`;
    expect(await read(over)).toMatchObject({ kind: "ok", input: null });
    // Written past the limit, parsed within it: dot segments the URL parser removes.
    const dotted = `${WITNESS_URI}/${"./".repeat(INBOX_URL_LIMIT / 2)}inbox`;
    expect(dotted.length).toBeGreaterThan(INBOX_URL_LIMIT);
    const parsed = await read(dotted);
    expect(parsed.kind === "ok" ? parsed.input?.inboxUrl : parsed.kind).toBe(`${WITNESS_URI}/inbox`);
  });
});

// The instant an ISO 8601 time as Ruby writes it names (a year of four digits or more, signed when negative;
// microseconds), cut to milliseconds as the Store keeps it.
function railsInstant(iso: string): number {
  const parts = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})\d{3}Z$/.exec(iso);
  if (parts === null) {
    throw new Error(`not a Rails time: ${iso}`);
  }
  const [year, month, day, hour, minute, second, ms] = parts.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const time = new Date(0);
  time.setUTCFullYear(year, month - 1, day);
  time.setUTCHours(hour, minute, second, ms);
  return time.getTime();
}

describe("an actor's published, as Mastodon assigns it (#1710)", () => {
  // test/fixtures/rails-time.json: what ActiveRecord 8.1.3.1 assigns for each string (rails-time.rb captures it).
  it("reads an actor's published as Rails casts it", () => {
    expect([railsTimes.activerecord, railsTimes.ruby]).toEqual(["8.1.3.1", "4.0.9"]);
    const counts = { read: 0, none: 0, listed: 0 };
    for (const row of railsTimes.rows) {
      const kopje = railsTime(row.value);
      if (row.listed) {
        // A form only Rails reads (docs/mastodon-deviations.md): Rails assigns a value, Kopje none.
        counts.listed++;
        expect(kopje, row.value).toBeNull();
        expect(row.rails === null || row.rails === "blank", row.value).toBe(false);
      } else if (row.rails === null || row.rails === "blank") {
        counts.none++;
        expect(kopje, row.value).toBeNull();
      } else {
        counts.read++;
        expect(kopje === null ? null : Date.parse(kopje), row.value).toBe(railsInstant(row.rails));
      }
    }
    expect(counts.read).toBeGreaterThan(50);
    expect(counts.none).toBeGreaterThan(15);
    expect(counts.listed).toBeGreaterThan(35);
    // Around a month's or a year's end under an offset that crosses a day (time.c vtm_add_offset, vtm_add_day): every
    // pair is a form Kopje reads, its value Rails'.
    for (const [value, rails] of railsTimes.crossing as [string, string][]) {
      const kopje = railsTime(value);
      expect(kopje === null ? null : Date.parse(kopje), value).toBe(railsInstant(rails));
    }
    expect(railsTimes.crossing).toHaveLength(16 * 8 * 12);
    // A day 31 of a shorter month that the offset carries into the next day is the last day of the month before.
    expect(railsTime("2020-04-31T23:59:60-00:01")).toBe("2020-03-31T00:01:00.000Z");
    // Those Date.parse reads otherwise: Rails' cast is not Date.parse.
    expect(["0", "2020", "01/02/2020"].map(railsTime)).toEqual([null, null, null]);
    expect(railsTime("2021-02-29T00:00:00Z")).toBe("2021-03-01T00:00:00.000Z");
    for (const value of [5, {}, [], null, true]) {
      expect(railsTime(value)).toBeNull();
    }
  });

  it("stores an actor whose published Rails would not read, created at the Store's now", async () => {
    const t = await setup();
    const cases: [string, (document: Json) => Json, string][] = [
      ["a number", (d) => ({ ...d, published: 5 }), new Date(NOW).toISOString()],
      ["an object", (d) => ({ ...d, published: {} }), new Date(NOW).toISOString()],
      ["an array", (d) => ({ ...d, published: [] }), new Date(NOW).toISOString()],
      ["garbage", (d) => ({ ...d, published: "garbage" }), new Date(NOW).toISOString()],
      [
        "as:published",
        ({ published: _published, ...d }) => ({ ...d, "as:published": "garbage" }),
        new Date(NOW).toISOString(),
      ],
      // A date alone, which Fedify refused, and a day past the month's end, rolled over as Rails rolls it.
      ["a date", (d) => ({ ...d, published: "2020-01-05" }), "2020-01-05T00:00:00.000Z"],
      ["February 29", (d) => ({ ...d, published: "2021-02-29T00:00:00Z" }), "2021-03-01T00:00:00.000Z"],
      // An offset carrying April 31 into the next day: Ruby's Time.new gives March 31.
      ["April 31 across a day", (d) => ({ ...d, published: "2020-04-31T23:59:60-00:01" }), "2020-03-31T00:01:00.000Z"],
    ];
    let n = 0;
    for (const [label, change, created] of cases) {
      const name = `published${++n}`;
      const actor = await mastodonActor(t.web, name);
      expect(await resolved(t, actor, change), label).toEqual([`${name}@mastodon.example`]);
      expect(await sql(t.store, "SELECT created_at FROM accounts WHERE uri = ?", actor.uri), label).toEqual([
        { created_at: created },
      ]);
    }
  });
});

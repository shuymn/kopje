import { decodeMultibase, encodeMultibase } from "@fedify/fedify";
import { expect } from "vitest";

import { createRemoteLoaders, type FederationState, instanceActorKey } from "../src/federation/federation";
import { DOCUMENT_BODY_LIMIT, requestBudget } from "../src/federation/loader";
import {
  ACTOR_VIEW_CONTEXT,
  actorProjection,
  fedifyHandOff,
  type HandOffPath,
  INBOX_URL_LIMIT,
  MAX_ALIASES,
  MAX_PUBLIC_KEYS,
} from "../src/federation/remote-actor";
import * as remoteActor from "../src/federation/remote-actor";
import { MAX_JSON_NODES, withinJsonBounds } from "../src/platform/json-bounds";
import { NOW } from "./app-helpers";
import { fixtureKeyGen, LEGACY, setDomain } from "./federation-helpers";
import {
  EC_SPKI_BASE64,
  ED25519_MULTIBASE,
  RANDOM_BASE64,
  RSA_2048_PEM,
  RSA_11776_MULTIBASE,
  RSA_11776_PEM,
} from "./fixtures/witness-keys";
import { BUILD, migratedStore } from "./helpers";
import type { RemoteWeb } from "./inbox-helpers";

// Documents of the actor-reading witness (test/remote-actor-view.test.ts), each at a bound of actorProjection (RES-2).

type Json = Record<string, unknown>;

export const AS = "https://www.w3.org/ns/activitystreams";
const SECURITY = "https://w3id.org/security/v1";
const CID = "https://www.w3.org/ns/cid/v1";
export const ORIGIN = "https://remote.example";
export const URI = `${ORIGIN}/users/bob`;
const MASTODON_CONTEXT = [AS, SECURITY, CID, { toot: "http://joinmastodon.org/ns#" }];

const encoder = new TextEncoder();
export const bytes = (value: string | Uint8Array): number =>
  typeof value === "string" ? encoder.encode(value).byteLength : value.byteLength;
const json = (document: unknown): string => JSON.stringify(document);

// RES-2: the most bytes a projection holds beyond three times the document's: MEMBERS_OVERHEAD (fixed context and
// member syntax, every string empty) plus INBOX_URL_LIMIT (normalising can write nine bytes for one).
export const MEMBERS_OVERHEAD = bytes(
  json({
    "@context": ACTOR_VIEW_CONTEXT,
    id: "",
    type: "Organization",
    preferredUsername: "",
    inbox: "",
    name: "",
    summary: "",
    alsoKnownAs: Array.from({ length: MAX_ALIASES }, () => ""),
    publicKey: Array.from({ length: MAX_PUBLIC_KEYS }, () => ({ id: "", type: "Key", owner: "", publicKeyPem: "" })),
    assertionMethod: Array.from({ length: MAX_PUBLIC_KEYS }, () => ({
      id: "",
      type: "Multikey",
      controller: "",
      publicKeyMultibase: "",
    })),
  }),
);
export const PROJECTION_OVERHEAD = MEMBERS_OVERHEAD + INBOX_URL_LIMIT;

export const actor = (context: unknown, extra: Json = {}): Json => ({
  "@context": context,
  id: URI,
  type: "Person",
  preferredUsername: "bob",
  inbox: `${URI}/inbox`,
  ...extra,
});
const legacy = (i: number, publicKeyPem: string) => ({ id: `${URI}#k${i}`, owner: URI, publicKeyPem });
const multikey = (i: number, publicKeyMultibase: string) => ({
  id: `${URI}#m${i}`,
  type: "Multikey",
  controller: URI,
  publicKeyMultibase,
});
const keyed = (extra: Json = {}): Json =>
  actor(MASTODON_CONTEXT, {
    publicKey: legacy(0, RSA_2048_PEM),
    assertionMethod: [multikey(0, ED25519_MULTIBASE)],
    ...extra,
  });
const ten = <T>(entry: (i: number) => T): T[] => Array.from({ length: MAX_PUBLIC_KEYS }, (_, i) => entry(i));

const pem = (base64: string) => `-----BEGIN PUBLIC KEY-----\n${base64}\n-----END PUBLIC KEY-----\n`;
// A PEM padded with newlines inside its base64 (which the importer strips) to exactly `length` code units.
export const padded = (text: string, length: number) =>
  text.replace("-----\n", `-----\n${"\n".repeat(length - text.length)}`);

function largest(build: (n: number) => string, high: number): string {
  let low = 0;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const text = build(middle);
    if (bytes(text) <= DOCUMENT_BODY_LIMIT && withinJsonBounds(JSON.parse(text))) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return build(low);
}

function filling(document: Json): string {
  const room = DOCUMENT_BODY_LIMIT - bytes(json({ ...document, name: "", summary: "" }));
  const half = Math.floor(room / 2);
  return json({ ...document, name: "n".repeat(half), summary: "s".repeat(room - half) });
}

// Objects of two members, each under a term with a scoped context of preloaded documents (schema.org, identity/v1).
export const SCOPED = {
  a: { "@id": `${ORIGIN}/ns/a`, "@context": "http://schema.org/" },
  b: { "@id": `${ORIGIN}/ns/b`, "@context": [AS, "https://w3id.org/identity/v1"] },
};
export const tree = (depth: number): Json => (depth === 0 ? { c: "leaf" } : { a: tree(depth - 1), b: tree(depth - 1) });
export function deepest<T>(build: (tree: Json) => T): T {
  let depth = 1;
  while (withinJsonBounds(build(tree(depth + 1)))) {
    depth++;
  }
  expect(depth).toBeGreaterThan(8);
  return build(tree(depth));
}

function corruptMultibase(multibase: string): string {
  const decoded = new Uint8Array(decodeMultibase(multibase));
  decoded[2] = 0x00; // after the two bytes of the rsa-pub multicodec: the DER SEQUENCE tag
  return new TextDecoder().decode(encodeMultibase("base58btc", decoded));
}

// A name and summary of bytes that are not UTF-8 (each read as U+FFFD), to the body limit.
function invalidBytes(): Uint8Array {
  const text = json(actor(MASTODON_CONTEXT, { publicKey: legacy(0, RSA_2048_PEM), name: "NAME", summary: "SUMMARY" }));
  const [a, rest] = text.split('"NAME"') as [string, string];
  const [b, c] = rest.split('"SUMMARY"') as [string, string];
  const parts = [encoder.encode(`${a}"`), encoder.encode(`"${b}"`), encoder.encode(`"${c}`)];
  const room = DOCUMENT_BODY_LIMIT - parts.reduce((sum, part) => sum + part.length, 0);
  const half = Math.floor(room / 2);
  const out = new Uint8Array(DOCUMENT_BODY_LIMIT);
  let at = 0;
  for (const part of [
    parts[0]!,
    new Uint8Array(half).fill(0xff),
    parts[1]!,
    new Uint8Array(room - half).fill(0xff),
    parts[2]!,
  ]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const spliced = (document: Json, filler: (n: number) => string) => {
  const text = json(document);
  return largest((n) => text.replace('"X"', `"${filler(n)}"`), DOCUMENT_BODY_LIMIT);
};

export type WitnessCase = {
  raw: string | Uint8Array;
  keys: number;
  aliases?: number;
  inbox?: string | null;
  imports?: number;
  subtle?: number;
  text?: [string, string];
};

export async function remoteLoaders(web: RemoteWeb) {
  const store = await migratedStore();
  await setDomain(store, "social.example");
  await instanceActorKey((call) => call(store), BUILD, LEGACY.kek, fixtureKeyGen);
  const state: FederationState = { resolvedUsername: null, source: null, storeError: null, ticket: null };
  const deps = {
    domain: "social.example",
    build: BUILD,
    store: () => store,
    kek: LEGACY.kek,
    now: () => NOW,
    keygen: fixtureKeyGen,
    loader: web.loader,
  };
  return () => createRemoteLoaders(deps, state, null, requestBudget(Date.now()));
}

export async function servedProjections(web: RemoteWeb, seen: HandedAnswer[], path: HandOffPath): Promise<string[]> {
  const handed = seen.filter((answer) => answer.path === path);
  for (const answer of handed) {
    const served = web.served.get(answer.url.split("#")[0]!);
    expect(served, answer.url).toBeDefined();
    expect(answer, answer.url).toEqual({
      path,
      url: answer.url,
      document: await actorProjection(served!.body),
      contextUrl: null,
    });
  }
  return handed.map((answer) => answer.url);
}

export type HandedAnswer = { path: HandOffPath; url: string; document: unknown; contextUrl: string | null };
export function observeHandOff() {
  const seen: HandedAnswer[] = [];
  const hook = (remoteActor as Record<string, unknown>).fedifyHandOff as typeof fedifyHandOff | undefined;
  if (hook !== undefined) {
    hook.observe = (path, url, answer) => {
      seen.push({ path, url, document: answer.document, contextUrl: answer.contextUrl });
    };
  }
  return {
    seen,
    observed: hook !== undefined,
    stop: () => {
      if (hook !== undefined) {
        hook.observe = null;
      }
    },
  };
}

export const WITNESS: Record<string, () => WitnessCase> = {
  "a key-bearing actor": () => ({ raw: json(keyed()), keys: 2, imports: 2, subtle: 4 }),
  "a null summary": () => ({
    raw: json(
      actor([AS, SECURITY], { name: "Bob", summary: null, publicKey: { ...legacy(0, RSA_2048_PEM), type: "Key" } }),
    ),
    keys: 1,
    text: ["Bob", ""],
  }),
  "a null name": () => ({
    raw: json(actor([AS, SECURITY], { name: null, summary: "<p>bio</p>", publicKey: legacy(0, RSA_2048_PEM) })),
    keys: 1,
    text: ["", "<p>bio</p>"],
  }),
  "accepted key material near its length limits, text filling the body": () => ({
    raw: filling(
      actor([AS, SECURITY], {
        publicKey: ten((i) => legacy(i, padded(RSA_11776_PEM, 8192))),
        assertionMethod: ten((i) => multikey(i, RSA_11776_MULTIBASE)),
      }),
    ),
    keys: 2 * MAX_PUBLIC_KEYS,
    imports: 2 * MAX_PUBLIC_KEYS,
    subtle: 4 * MAX_PUBLIC_KEYS,
  }),
  "key material failing late, text filling the body": () => ({
    raw: filling(
      actor([AS, SECURITY], {
        publicKey: ten((i) => legacy(i, i % 2 === 1 ? padded(pem(EC_SPKI_BASE64), 8192) : pem(RANDOM_BASE64))),
        assertionMethod: ten((i) => multikey(i, corruptMultibase(RSA_11776_MULTIBASE))),
      }),
    ),
    keys: 0,
    imports: 2 * MAX_PUBLIC_KEYS,
  }),
  "key material at its length limits": () => ({
    raw: json(
      actor(MASTODON_CONTEXT, {
        publicKey: ten((i) => legacy(i, pem("A".repeat(8192 - 53)))),
        assertionMethod: ten((i) => multikey(i, `z${"2".repeat(2047)}`)),
      }),
    ),
    keys: 0,
    imports: 2 * MAX_PUBLIC_KEYS,
  }),
  "every kept member at its bound, keys valid": () => ({
    raw: json(
      keyed({
        publicKey: ten((i) => legacy(i, RSA_2048_PEM)),
        assertionMethod: ten((i) => multikey(i, ED25519_MULTIBASE)),
        alsoKnownAs: Array.from({ length: MAX_ALIASES }, (_, i) => `${ORIGIN}/${"p".repeat(2000)}/${i}`),
        name: "n".repeat(150_000),
        summary: "s".repeat(150_000),
      }),
    ),
    keys: 2 * MAX_PUBLIC_KEYS,
    aliases: MAX_ALIASES,
    imports: 2 * MAX_PUBLIC_KEYS,
  }),
  "aliases to the value bound": () => ({
    raw: largest(
      (n) => json(actor([AS], { alsoKnownAs: Array.from({ length: n }, (_, i) => `${ORIGIN}/a/${i}`) })),
      MAX_JSON_NODES,
    ),
    keys: 0,
    aliases: MAX_ALIASES,
  }),
  "nesting to the depth bound": () => {
    const nest = (depth: number): unknown => (depth === 0 ? "x" : [nest(depth - 1)]);
    return {
      raw: largest(
        (depth) => json(keyed({ alsoKnownAs: [`${ORIGIN}/a`], name: "n", summary: "s", attachment: nest(depth) })),
        64,
      ),
      keys: 2,
      aliases: 1,
    };
  },
  "nested arrays to the value bound": () => ({
    raw: largest(
      (n) => json(actor([AS], { alsoKnownAs: Array.from({ length: n }, (_, i) => [`${ORIGIN}/a/${i}`]) })),
      MAX_JSON_NODES,
    ),
    keys: 0,
    aliases: 0,
  }),
  "scoped definitions in the root context": () => ({
    raw: json(deepest((t) => actor([AS, SCOPED], { alsoKnownAs: t }))),
    keys: 0,
    aliases: 0,
  }),
  "scoped definitions in a nested context": () => ({
    raw: json(deepest((t) => actor([AS], { alsoKnownAs: { "@context": SCOPED, ...t } }))),
    keys: 0,
    aliases: 0,
  }),
  "remote contexts in the root context": () => {
    const urls = [`${ORIGIN}/contexts/0`, `${ORIGIN}/contexts/1`];
    return { raw: json(actor([AS, ...Array.from({ length: 1000 }, (_, i) => urls[i % 2])], { name: "Bob" })), keys: 0 };
  },
  "an inbox at the body limit": () => ({
    raw: largest((n) => json(actor([AS, SECURITY], { inbox: "/".repeat(n) })), DOCUMENT_BODY_LIMIT),
    keys: 0,
    inbox: null,
  }),
  "an inbox in an object at the body limit": () => ({
    raw: largest((n) => json(actor([AS, SECURITY], { inbox: { id: "/".repeat(n) } })), DOCUMENT_BODY_LIMIT),
    keys: 0,
    inbox: null,
  }),
  "multibase key material at the body limit": () => ({
    raw: largest((n) => json(keyed({ assertionMethod: [multikey(1, `z${"2".repeat(n)}`)] })), DOCUMENT_BODY_LIMIT),
    keys: 1,
    imports: 1,
  }),
  "PEM key material at the body limit": () => ({
    raw: largest((n) => json(keyed({ publicKey: legacy(1, pem("A".repeat(n))) })), DOCUMENT_BODY_LIMIT),
    keys: 1,
    imports: 1,
  }),
  "member names at the body limit": () => ({
    raw: largest(
      (n) => json(actor([AS, SECURITY], { attachment: { [`${"k".repeat(n)}a`]: 1, [`${"k".repeat(n)}b`]: 2 } })),
      DOCUMENT_BODY_LIMIT,
    ),
    keys: 0,
  }),
  "many long member names at the body limit": () => ({
    raw: largest(
      (n) =>
        json(
          actor([AS, SECURITY], {
            attachment: Object.fromEntries(Array.from({ length: n }, (_, i) => [`${"k".repeat(1000)}${i}`, 1])),
          }),
        ),
      MAX_JSON_NODES,
    ),
    keys: 0,
  }),
  "text of bytes that are not UTF-8 at the body limit": () => ({ raw: invalidBytes(), keys: 1, imports: 1 }),
  "text of astral escapes at the body limit": () => ({
    raw: spliced(actor(MASTODON_CONTEXT, { publicKey: legacy(0, RSA_2048_PEM), name: "X" }), (n) =>
      "\\ud83d\\ude00".repeat(Math.floor(n / 12)),
    ),
    keys: 1,
    imports: 1,
  }),
  "text of control escapes at the body limit": () => ({
    raw: spliced(actor(MASTODON_CONTEXT, { publicKey: legacy(0, RSA_2048_PEM), name: "X" }), (n) =>
      "\\u0001".repeat(Math.floor(n / 6)),
    ),
    keys: 1,
    imports: 1,
  }),
};

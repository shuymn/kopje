import { exportSpki, signRequest } from "@fedify/fedify";
import { Temporal } from "temporal-polyfill";
import { vi } from "vitest";

import type { RemoteActorInput } from "../src/domain/remote-actors";
import { bytesToBase64, RSA_ALGORITHM } from "../src/security/key-wrap";
import { NOW } from "./app-helpers";

// Remote servers for inbox tests: synthetic, real-shaped actor documents (Mastodon 4.x and Misskey 2024+) served by
// an in-memory fetch, and activities signed as those servers sign them (draft-cavage, rsa-sha256, Digest). Nothing is
// fetched from a real server.

export const AP = "application/activity+json";

// A WebFinger answer for `resource` on its domain: `subject`, and the actor `self`.
export function serveWebFinger(web: RemoteWeb, resource: string, subject: string, self: string): void {
  const host = resource.split("@")[1]!;
  web.serve(
    `https://${host}/.well-known/webfinger?resource=${encodeURIComponent(resource)}`,
    { subject, links: [{ rel: "self", type: AP, href: self }] },
    "application/jrd+json",
  );
}

// The WebFinger answer that confirms an actor document's handle (federation/resolve.ts confirmHandle): its
// preferredUsername at its host (without its trailing dots, as hostDomain reads it), naming the actor itself, as the actor's own server answers.
export function serveOwnHandle(web: RemoteWeb, document: Record<string, unknown>): void {
  const { id, preferredUsername } = document;
  if (typeof id === "string" && typeof preferredUsername === "string") {
    const handle = `acct:${preferredUsername}@${new URL(id).hostname.replace(/\.+$/, "")}`;
    serveWebFinger(web, handle, handle, id);
  }
}
export const LOCAL = "https://kopje.test";
export const MASTODON = "https://mastodon.example";
export const MISSKEY = "https://misskey.example";

// raw: the body's text or bytes as served, in place of body's JSON (for what JSON.stringify cannot write, such as 1e400
// or bytes that are not UTF-8).
type Served = {
  status: number;
  body?: unknown;
  raw?: string | Uint8Array;
  contentType?: string;
  location?: string;
  delayMs?: number;
};

// An in-memory web of remote documents. Unknown URLs answer 404; status 0 is a network failure.
export class RemoteWeb {
  readonly served = new Map<string, Served>();
  readonly fetched: string[] = [];
  // The keyId each fetch was signed with ('unsigned' if none).
  readonly signers: string[] = [];
  // The key each fetch was signed with, from a draft-cavage Signature or an RFC 9421 Signature-Input ('unsigned' if
  // neither).
  readonly keyIds: string[] = [];
  // URLs answered only to a fetch signed with the given keyId (403 otherwise), as a followers-only object is.
  readonly signedOnly = new Map<string, string>();
  // URLs that answer 401 to a fetch signed with a draft-cavage Signature alone, and as served to one signed with RFC
  // 9421, as a server requiring RFC 9421 answers.
  readonly rfc9421Only = new Set<string>();
  // URLs whose next fetch waits at a gate (hold): a deterministic interleaving point, never a timer.
  readonly #held = new Map<string, { reached: () => void; gate: Promise<void>; snapshot: boolean }[]>();

  // The next fetch of `url` not held yet stops before it is answered: `reached` resolves when it arrives, and it is
  // answered when `release` is called, as served then, or with snapshot as served when the fetch arrived (a document
  // the remote sent before it changed, delivered late). Each call holds one more fetch, in order.
  hold(url: string, options: { snapshot?: boolean } = {}): { reached: Promise<void>; release: () => void } {
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const snapshot = options.snapshot === true;
    this.#held.set(url, [...(this.#held.get(url) ?? []), { reached, gate, snapshot }]);
    return { reached: arrived, release };
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    url.hash = "";
    const held = this.#held.get(url.href)?.shift();
    const snapshot = held?.snapshot === true ? { served: this.served.get(url.href) } : undefined;
    if (held !== undefined) {
      held.reached();
      await held.gate;
    }
    return this.answer(request, url, snapshot);
  }) as typeof fetch;

  private answer(request: Request, url: URL, snapshot?: { served: Served | undefined }): Promise<Response> {
    this.fetched.push(url.href);
    const signer = /keyId="([^"]+)"/.exec(request.headers.get("signature") ?? "")?.[1] ?? "unsigned";
    this.signers.push(signer);
    const input = /keyid="([^"]+)"/.exec(request.headers.get("signature-input") ?? "")?.[1];
    this.keyIds.push(signer === "unsigned" ? (input ?? "unsigned") : signer);
    const only = this.signedOnly.get(url.href);
    if (only !== undefined && only !== signer) {
      return Promise.resolve(new Response("Forbidden", { status: 403 }));
    }
    if (this.rfc9421Only.has(url.href) && input === undefined) {
      return Promise.resolve(new Response("Unauthorized", { status: 401 }));
    }
    const served = snapshot === undefined ? this.served.get(url.href) : snapshot.served;
    if (served === undefined) {
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }
    if (served.status === 0) {
      return Promise.reject(new TypeError("network connection lost"));
    }
    const body = served.raw ?? (served.body === undefined ? null : JSON.stringify(served.body));
    const headers: Record<string, string> = { "content-type": served.contentType ?? AP };
    if (served.location !== undefined) {
      headers.location = served.location;
    }
    const response = new Response(body, { status: served.status, headers });
    return served.delayMs === undefined
      ? Promise.resolve(response)
      : new Promise<Response>((resolve) => setTimeout(() => resolve(response), served.delayMs));
  }

  get loader() {
    return { fetch: this.fetch, checkHost: () => Promise.resolve() };
  }

  serve(url: string, body: unknown, contentType = AP): void {
    this.served.set(url, { status: 200, body, contentType });
  }

  serveRaw(url: string, raw: string | Uint8Array, contentType = AP): void {
    this.served.set(url, { status: 200, raw, contentType });
  }

  fail(url: string, status: number): void {
    this.served.set(url, { status });
  }

  redirect(url: string, location: string): void {
    this.served.set(url, { status: 302, location });
  }

  delay(url: string, delayMs: number): void {
    const served = this.served.get(url);
    if (served !== undefined) {
      this.served.set(url, { ...served, delayMs });
    }
  }
}

const pairs = new Map<number, Promise<CryptoKeyPair>>();

// RSA key pairs, generated once per test file and shared by index.
function keyPair(index: number): Promise<CryptoKeyPair> {
  let pair = pairs.get(index);
  if (pair === undefined) {
    pair = crypto.subtle.generateKey(
      { ...RSA_ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    ) as Promise<CryptoKeyPair>;
    pairs.set(index, pair);
  }
  return pair;
}

export type TestActor = {
  uri: string;
  keyId: string;
  privateKey: CryptoKey;
  pem: string;
  document: Record<string, unknown>;
};

const MASTODON_CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    toot: "http://joinmastodon.org/ns#",
    featured: { "@id": "toot:featured", "@type": "@id" },
    featuredTags: { "@id": "toot:featuredTags", "@type": "@id" },
    alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
    movedTo: { "@id": "as:movedTo", "@type": "@id" },
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    discoverable: "toot:discoverable",
    suspended: "toot:suspended",
    memorial: "toot:memorial",
    indexable: "toot:indexable",
    attributionDomains: { "@id": "toot:attributionDomains", "@type": "@id" },
    focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
    showFeatured: "toot:showFeatured",
    showMedia: "toot:showMedia",
    showRepliesInMedia: "toot:showRepliesInMedia",
  },
];

// A Mastodon 4.x Person, as ActivityPub::ActorSerializer renders it.
export async function mastodonActor(
  web: RemoteWeb,
  username: string,
  options: { key?: number; origin?: string; uri?: string; extra?: Record<string, unknown> } = {},
): Promise<TestActor> {
  const origin = options.origin ?? MASTODON;
  const uri = options.uri ?? `${origin}/users/${username}`;
  const pair = await keyPair(options.key ?? 0);
  const pem = await exportSpki(pair.publicKey);
  const document: Record<string, unknown> = {
    "@context": MASTODON_CONTEXT,
    id: uri,
    type: "Person",
    following: `${uri}/following`,
    followers: `${uri}/followers`,
    inbox: `${uri}/inbox`,
    outbox: `${uri}/outbox`,
    featured: `${uri}/collections/featured`,
    featuredTags: `${uri}/collections/tags`,
    preferredUsername: username,
    name: `${username} <b>display</b>`,
    summary:
      '<p>Bio with <a href="https://mastodon.example/tags/x" class="mention hashtag" rel="tag">#<span>x</span></a></p>',
    url: `${origin}/@${username}`,
    manuallyApprovesFollowers: false,
    discoverable: true,
    indexable: false,
    published: "2023-04-01T00:00:00Z",
    memorial: false,
    devices: `${uri}/collections/devices`,
    publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: pem },
    tag: [],
    attachment: [{ type: "PropertyValue", name: "Site", value: '<a href="https://example.com">example.com</a>' }],
    endpoints: { sharedInbox: `${origin}/inbox` },
    icon: { type: "Image", mediaType: "image/png", url: `${origin}/system/avatars/${username}.png` },
    image: { type: "Image", mediaType: "image/png", url: `${origin}/system/headers/${username}.png` },
    ...options.extra,
  };
  web.serve(uri, document);
  serveOwnHandle(web, document);
  return { uri, keyId: `${uri}#main-key`, privateKey: pair.privateKey, pem, document };
}

export const MISSKEY_CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  {
    Key: "sec:Key",
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    quoteUrl: "as:quoteUrl",
    fedibird: "http://fedibird.com/ns#",
    quoteUri: "fedibird:quoteUri",
    toot: "http://joinmastodon.org/ns#",
    Emoji: "toot:Emoji",
    featured: "toot:featured",
    discoverable: "toot:discoverable",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    misskey: "https://misskey-hub.net/ns#",
    _misskey_content: "misskey:_misskey_content",
    _misskey_quote: "misskey:_misskey_quote",
    _misskey_reaction: "misskey:_misskey_reaction",
    _misskey_votes: "misskey:_misskey_votes",
    _misskey_summary: "misskey:_misskey_summary",
    _misskey_followedMessage: "misskey:_misskey_followedMessage",
    _misskey_requireSigninToViewContents: "misskey:_misskey_requireSigninToViewContents",
    isCat: "misskey:isCat",
    vcard: "http://www.w3.org/2006/vcard/ns#",
  },
];

// A Misskey Person, as ApRendererService#renderPerson renders it: aid-style ids, the _misskey_* extensions, isCat,
// a sharedInbox at the top level as well as under endpoints, and a Key-typed publicKey.
export async function misskeyActor(
  web: RemoteWeb,
  id: string,
  username: string,
  options: { key?: number; extra?: Record<string, unknown> } = {},
): Promise<TestActor> {
  const uri = `${MISSKEY}/users/${id}`;
  const pair = await keyPair(options.key ?? 1);
  const pem = await exportSpki(pair.publicKey);
  const document: Record<string, unknown> = {
    "@context": MISSKEY_CONTEXT,
    type: "Person",
    id: uri,
    inbox: `${uri}/inbox`,
    outbox: `${uri}/outbox`,
    followers: `${uri}/followers`,
    following: `${uri}/following`,
    featured: `${uri}/collections/featured`,
    sharedInbox: `${MISSKEY}/inbox`,
    endpoints: { sharedInbox: `${MISSKEY}/inbox` },
    url: `${MISSKEY}/@${username}`,
    preferredUsername: username,
    name: "みすきー :cat:",
    summary:
      '<p><span>にゃーん</span><br><a href="https://misskey.example/@friend" class="u-url mention">@friend</a></p>',
    _misskey_summary: "にゃーん\n@friend",
    _misskey_followedMessage: null,
    _misskey_requireSigninToViewContents: false,
    icon: { type: "Image", url: `${MISSKEY}/files/avatar-${id}.webp`, sensitive: false, name: null },
    image: null,
    backgroundUrl: null,
    tag: [
      {
        id: `${MISSKEY}/emojis/cat`,
        type: "Emoji",
        name: ":cat:",
        icon: { type: "Image", url: `${MISSKEY}/e/cat.png` },
      },
    ],
    manuallyApprovesFollowers: false,
    discoverable: true,
    publicKey: { id: `${uri}#main-key`, type: "Key", owner: uri, publicKeyPem: pem },
    isCat: true,
    attachment: [],
    ...options.extra,
  };
  web.serve(uri, document);
  serveOwnHandle(web, document);
  return { uri, keyId: `${uri}#main-key`, privateKey: pair.privateKey, pem, document };
}

export type SignOptions = {
  keyId?: string;
  privateKey?: CryptoKey;
  contentType?: string;
  at?: number;
  headers?: Record<string, string>;
  // An RFC 9421 signature instead: Fedify's default components, or the given ones (a name, or a name with parameters)
  // followed by content-digest unless digest is false (Fedify adds it to any signature it makes over a body, so without
  // it the body goes unsigned). The Content-Digest header is always sent, signed or not.
  rfc9421?: { components?: (string | { value: string; params: Record<string, unknown> })[]; digest?: boolean };
};

// The init of a POST of `activity` to `path`, signed as `actor` signs (Date at `at`, Digest, Host).
export async function signedInit(
  actor: TestActor,
  path: string,
  activity: unknown,
  options: SignOptions = {},
): Promise<RequestInit> {
  // A string or bytes are sent as they are (bytes that are not UTF-8 included).
  const body = typeof activity === "string" || activity instanceof Uint8Array ? activity : JSON.stringify(activity);
  const rfc9421 = options.rfc9421;
  // Fedify's signer writes Content-Digest from the body it signs; without one (digest false), it is written here.
  const digest =
    rfc9421?.digest !== false
      ? {}
      : {
          "content-digest": `sha-256=:${bytesToBase64(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", typeof body === "string" ? new TextEncoder().encode(body) : body),
            ),
          )}:`,
        };
  const unsigned = new Request(`${LOCAL}${path}`, {
    method: "POST",
    headers: { "content-type": options.contentType ?? AP, ...digest, ...options.headers },
    body,
  });
  const currentTime = Temporal.Instant.fromEpochMilliseconds(options.at ?? NOW);
  const components = rfc9421?.components?.map((c) => (typeof c === "string" ? { value: c, params: {} } : c));
  const signed = await signRequest(
    unsigned,
    options.privateKey ?? actor.privateKey,
    new URL(options.keyId ?? actor.keyId),
    rfc9421 === undefined
      ? { spec: "draft-cavage-http-signatures-12", currentTime }
      : {
          spec: "rfc9421",
          currentTime,
          ...(components === undefined ? {} : { rfc9421: { components } }),
          ...(rfc9421.digest === false ? { body: null } : {}),
        },
  );
  return { method: "POST", headers: signed.headers, body };
}

// A test RemoteActorInput's claim, confirmed as WebFinger would confirm it for its actor: the Store stores a new actor
// only under a confirmed handle (domain/remote-actors.ts acceptedHandle).
export function confirmedAs(username: string, domain: string): Pick<RemoteActorInput, "claim" | "confirmed"> {
  return { claim: { username, domain }, confirmed: { username, domain } };
}

// What a test's RemoteActorInput leaves at its defaults: a Person with no profile text or images, flags off, no shared
// inbox, keys or emoji, and an empty document. A fresh object each call.
export function actorDefaults(): Omit<RemoteActorInput, "uri" | "claim" | "confirmed" | "displayName" | "inboxUrl"> {
  return {
    actorType: "Person",
    note: "",
    url: null,
    avatarUrl: null,
    headerUrl: null,
    avatarDescription: "",
    headerDescription: "",
    showFeatured: null,
    showMedia: null,
    showRepliesInMedia: null,
    locked: false,
    discoverable: null,
    indexable: false,
    sharedInboxUrl: null,
    published: null,
    keys: [],
    emojiTags: [],
    raw: "{}",
  };
}

// The answer `post` gives and the `kopje.inbox.refused` lines it logs (processInbox), the console silenced meanwhile.
export async function loggedRefusals(post: () => Promise<number>): Promise<{ status: number; refused: unknown[][] }> {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const status = await post();
    const refused = logs.mock.calls.filter(([entry]) => (entry as { event?: string }).event === "kopje.inbox.refused");
    return { status, refused };
  } finally {
    logs.mockRestore();
  }
}

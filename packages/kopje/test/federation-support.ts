import { type DocumentLoader, preloadedContexts } from "@fedify/fedify/runtime";
import { signRequest, verifyRequest } from "@fedify/fedify/sig";
import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import { exportPublicKeyPem, generateRsaKeyPair } from "../src/security/key-wrap";
import worker from "../src/worker";
import { ORIGIN } from "./support";

// Another server, answered in-process through the global fetch safeFetch wraps: its WebFinger, its actors and notes,
// and its inboxes. Every request the Worker makes is recorded with the actor whose signature it verifiably carries,
// checked against the key this Worker serves. The Queue's sends are held until `drain` consumes them.

export const REMOTE = "https://remote.example";
const AS = "https://www.w3.org/ns/activitystreams";
export const PUBLIC = `${AS}#Public`;

type Doc = Record<string, unknown>;

export type Seen = { method: string; url: string; userAgent: string | null; signedBy: string | null; body: Doc | null };

export type Remote = {
  keys: CryptoKeyPair;
  pem: string;
  documents: Map<string, Doc>;
  requests: Seen[];
  queued: DeliveryMessage[];
  inboxStatus: number;
};

const AP_JSON = { "content-type": "application/activity+json" };

// This Worker's own documents, for verifying the signatures it sends.
const localLoader: DocumentLoader = async (url) => {
  const context = preloadedContexts[url];
  if (context !== undefined) {
    return { contextUrl: null, document: context, documentUrl: url };
  }
  const response = await exports.default.fetch(new Request(url, { headers: { accept: "application/activity+json" } }));
  return { contextUrl: null, document: await response.json(), documentUrl: url };
};

async function signerOf(request: Request): Promise<string | null> {
  if (!request.headers.has("signature")) {
    return null;
  }
  const key = await verifyRequest(request.clone(), { documentLoader: localLoader, contextLoader: localLoader });
  return key?.ownerId?.href ?? null;
}

export function actorUri(name: string): string {
  return `${REMOTE}/users/${name}`;
}

export function addActor(remote: Remote, name: string, overrides: Doc = {}): Doc {
  const id = actorUri(name);
  const actor = {
    "@context": [AS, "https://w3id.org/security/v1"],
    id,
    type: "Person",
    preferredUsername: name,
    name: `Remote ${name}`,
    summary: `<p>About ${name}</p><script>alert(1)</script>`,
    url: `${REMOTE}/@${name}`,
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    followers: `${id}/followers`,
    following: `${id}/following`,
    endpoints: { sharedInbox: `${REMOTE}/inbox` },
    publicKey: { id: `${id}#main-key`, owner: id, publicKeyPem: remote.pem },
    ...overrides,
  };
  remote.documents.set(id, actor);
  return actor;
}

function webfinger(remote: Remote, url: URL): Response {
  const name = /^acct:([^@]+)@remote\.example$/.exec(url.searchParams.get("resource") ?? "")?.[1] ?? "";
  if (!remote.documents.has(actorUri(name))) {
    return new Response("not found", { status: 404 });
  }
  return Response.json({
    subject: `acct:${name}@remote.example`,
    links: [{ rel: "self", type: "application/activity+json", href: actorUri(name) }],
  });
}

// Installs the remote server and the Queue's hold; `vi.unstubAllGlobals()` and `vi.restoreAllMocks()` remove them.
export async function installRemote(): Promise<Remote> {
  const keys = await generateRsaKeyPair();
  const remote: Remote = {
    keys,
    pem: await exportPublicKeyPem(keys.publicKey),
    documents: new Map(),
    requests: [],
    queued: [],
    inboxStatus: 202,
  };
  vi.spyOn(env.QUEUE, "send").mockImplementation((body: unknown) => {
    remote.queued.push(body as DeliveryMessage);
    return Promise.resolve({} as QueueSendResponse);
  });
  vi.spyOn(env.QUEUE, "sendBatch").mockImplementation((messages: Iterable<MessageSendRequest>) => {
    remote.queued.push(...[...messages].map((message) => message.body as DeliveryMessage));
    return Promise.resolve({} as QueueSendBatchResponse);
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.clone().json<Doc>() : null;
    remote.requests.push({
      method: request.method,
      url: request.url,
      userAgent: request.headers.get("user-agent"),
      signedBy: await signerOf(request),
      body,
    });
    if (url.origin !== REMOTE) {
      return new Response("unexpected outbound request", { status: 599 });
    }
    if (url.pathname === "/.well-known/webfinger") {
      return webfinger(remote, url);
    }
    if (request.method === "POST") {
      return new Response(null, { status: url.pathname.endsWith("/inbox") ? remote.inboxStatus : 404 });
    }
    const document = remote.documents.get(`${url.origin}${url.pathname}`);
    return document === undefined
      ? new Response("not found", { status: 404 })
      : new Response(JSON.stringify(document), { headers: AP_JSON });
  });
  return remote;
}

type Signing = { keyId?: string; privateKey?: CryptoKey };

// An activity POSTed to an inbox of this Worker, signed as the remote actor `name` unless `signing` says otherwise.
// `env` answers through the Worker's module with those bindings instead of the runtime's own.
export async function deliverSigned(
  remote: Remote,
  name: string,
  activity: Doc,
  path = "/ap/inbox",
  { env: bindings, ...signing }: Signing & { env?: Env } = {},
): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: AP_JSON,
    body: JSON.stringify({ "@context": AS, actor: actorUri(name), ...activity }),
  });
  const keyId = new URL(signing.keyId ?? `${actorUri(name)}#main-key`);
  const signed = await signRequest(request, signing.privateKey ?? remote.keys.privateKey, keyId);
  return bindings === undefined
    ? exports.default.fetch(signed)
    : worker.fetch(signed as Request<unknown, IncomingRequestCfProperties>, bindings, {} as ExecutionContext);
}

// A GET of one of this Worker's ActivityPub documents, signed as the remote actor `name` unless `signing` says
// otherwise.
export async function getSigned(remote: Remote, name: string, path: string, signing: Signing = {}): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, { headers: { accept: "application/activity+json" } });
  const keyId = new URL(signing.keyId ?? `${actorUri(name)}#main-key`);
  return exports.default.fetch(await signRequest(request, signing.privateKey ?? remote.keys.privateKey, keyId));
}

// A key document that names `owner` as its owner without the owner's actor naming the key.
export async function addStrayKey(remote: Remote, owner: string): Promise<Required<Signing>> {
  const keys = await generateRsaKeyPair();
  const keyId = `${REMOTE}/keys/${remote.documents.size}`;
  remote.documents.set(keyId, {
    "@context": "https://w3id.org/security/v1",
    id: keyId,
    type: "Key",
    owner: actorUri(owner),
    publicKeyPem: await exportPublicKeyPem(keys.publicKey),
  });
  return { keyId, privateKey: keys.privateKey };
}

// Consumes every held Queue message through the Worker's queue handler.
export async function drain(remote: Remote): Promise<{ acked: number; retried: number }> {
  const outcome = { acked: 0, retried: 0 };
  const messages = remote.queued.splice(0).map((body, index) => ({
    id: `delivery-${index}`,
    body,
    attempts: 1,
    ack: () => outcome.acked++,
    retry: () => outcome.retried++,
  }));
  await worker.queue({ messages } as unknown as MessageBatch, env);
  return outcome;
}

// The activities the remote inboxes received since `from`, each with the actor that verifiably signed it.
export function delivered(remote: Remote, from = 0): { inbox: string; signedBy: string | null; activity: Doc }[] {
  return remote.requests
    .slice(from)
    .filter((seen) => seen.method === "POST" && seen.body !== null)
    .map((seen) => ({ inbox: seen.url, signedBy: seen.signedBy, activity: seen.body ?? {} }));
}

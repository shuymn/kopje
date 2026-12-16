import { signRequest } from "@fedify/fedify/sig";
import { env } from "cloudflare:workers";
import { base64url, importJWK, jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { StoredPush } from "../src/core/push";
import { isPushMessage, type PushMessage, pushPlaintext } from "../src/mastodon/push-delivery";
import type { Account, Notification, Relationship, Status, WebPushSubscription } from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { MAX_PUSH_PLAINTEXT, type PushEncoding, vapidKeys } from "../src/security/web-push";
import worker from "../src/worker";
import { actorUri, addActor, installRemote, PUBLIC, REMOTE, type Remote } from "./federation-support";
import { ORIGIN, OWNER_EMAIL } from "./support";

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "push-client";
const AS = "https://www.w3.org/ns/activitystreams";
const AP_JSON = { "content-type": "application/activity+json" };
const PUSH_ORIGIN = "https://push.example";
const SUBSCRIPTION = "/api/v1/push/subscription";
const MINUTE = 60_000;

const VAPID_JWK = {
  kty: "EC",
  crv: "P-256",
  x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
  y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
  d: "jpsQnnGQmL-YBIffH1136cspYG6-0iY7X1fCE9-E9LI",
};
const VAPID_PUBLIC_KEY = "BH_Nzidw9sRdQYPL7m_bS3tYBzM1e-nvE7rPbjx70VRFx_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0";
const { d: _private, ...VAPID_PUBLIC_JWK } = VAPID_JWK;

const withVapid = (raw: string | undefined): Env => ({ ...env, VAPID_JWK: raw });
const pushEnv = withVapid(JSON.stringify(VAPID_JWK));
const plainEnv = withVapid(undefined);

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; uri: string; token: string };
type Init = { method?: string; json?: unknown; form?: Record<string, string>; token?: string; env?: Env };

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;

const pushService = { status: 201, down: false, received: [] as Request[] };

async function api(path: string, init: Init = {}): Promise<Response> {
  const headers = new Headers();
  let body: string | null = null;
  if (init.form !== undefined) {
    body = new URLSearchParams(init.form).toString();
    headers.set("content-type", "application/x-www-form-urlencoded");
  } else if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  }
  if (init.token !== undefined) {
    headers.set("authorization", `Bearer ${init.token}`);
  }
  const method = init.method ?? (body === null ? "GET" : "POST");
  const request = new Request(`${ORIGIN}${path}`, { method, headers, body });
  return worker.fetch(
    request as Request<unknown, IncomingRequestCfProperties>,
    init.env ?? pushEnv,
    {} as ExecutionContext,
  );
}

async function ok<T>(path: string, init: Init = {}): Promise<T> {
  const response = await api(path, init);
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function refused(path: string, init: Init = {}): Promise<[number, string]> {
  const response = await api(path, init);
  const { error } = await response.json<{ error?: string }>();
  return [response.status, error ?? ""];
}

async function tokenFor(accountId: string | null, scopes: string, clientId = CLIENT_ID): Promise<string> {
  const token = randomToken();
  await store().createToken({
    token_hash: await sha256Hex(token),
    client_id: clientId,
    account_id: accountId,
    scopes,
    created_at: Date.now(),
  });
  return token;
}

async function member(name: string): Promise<Member> {
  const username = `local_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
  await store().signIn(email, session, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  return { id, username, uri: `${ORIGIN}/ap/users/${username}`, token: await tokenFor(id, "read write follow push") };
}

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;

type Client = { p256dh: Uint8Array; auth: Uint8Array; privateKey: CryptoKey };

async function newClient(): Promise<Client> {
  const pair = (await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair;
  const p256dh = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { p256dh, auth: crypto.getRandomValues(new Uint8Array(16)), privateKey: pair.privateKey };
}

const standardBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const text = (value: string) => new TextEncoder().encode(value);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", concat(ikm), "HKDF", false, ["deriveBits"]);
  const derive = { name: "HKDF", hash: "SHA-256", salt: concat(salt), info: concat(info) };
  return new Uint8Array(await crypto.subtle.deriveBits(derive, key, length * 8));
}

async function readPush(client: Client, request: Request): Promise<Doc> {
  const encoding = request.headers.get("content-encoding") as PushEncoding;
  const sent = new Uint8Array(await request.clone().arrayBuffer());
  const param = (header: string, name: string) => {
    const match = new RegExp(`(?:^|[;,\\s])${name}=([A-Za-z0-9_-]+)`).exec(request.headers.get(header) ?? "");
    return base64url.decode(match?.[1] ?? "");
  };
  const keyLength = sent[20] ?? 0;
  const salt = encoding === "aes128gcm" ? sent.slice(0, 16) : param("encryption", "salt");
  const senderKey = encoding === "aes128gcm" ? sent.slice(21, 21 + keyLength) : param("crypto-key", "dh");
  const record = encoding === "aes128gcm" ? sent.slice(21 + keyLength) : sent;
  const sender = await crypto.subtle.importKey("raw", concat(senderKey), P256, false, []);
  const ecdh = { name: "ECDH", public: sender } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const secret = new Uint8Array(await crypto.subtle.deriveBits(ecdh, client.privateKey, 256));
  let ikm: Uint8Array;
  let context: Uint8Array;
  if (encoding === "aes128gcm") {
    ikm = await hkdf(client.auth, secret, concat(text("WebPush: info\0"), client.p256dh, senderKey), 32);
    context = new Uint8Array(0);
  } else {
    ikm = await hkdf(client.auth, secret, text("Content-Encoding: auth\0"), 32);
    context = concat(text("P-256\0"), Uint8Array.of(0, 65), client.p256dh, Uint8Array.of(0, 65), senderKey);
  }
  const cek = await hkdf(salt, ikm, concat(text(`Content-Encoding: ${encoding}\0`), context), 16);
  const nonce = await hkdf(salt, ikm, concat(text("Content-Encoding: nonce\0"), context), 12);
  const key = await crypto.subtle.importKey("raw", concat(cek), "AES-GCM", false, ["decrypt"]);
  const opened = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: concat(nonce) }, key, record));
  const padding = ((opened[0] ?? 0) << 8) | (opened[1] ?? 0);
  const plaintext = encoding === "aes128gcm" ? opened.slice(0, opened.lastIndexOf(0x02)) : opened.slice(2 + padding);
  return JSON.parse(new TextDecoder().decode(plaintext)) as Doc;
}

async function vapidClaims(jwt: string): Promise<Doc> {
  const key = await importJWK(VAPID_PUBLIC_JWK, "ES256");
  const { payload, protectedHeader } = await jwtVerify(jwt, key, { audience: PUSH_ORIGIN });
  expect(protectedHeader).toEqual({ typ: "JWT", alg: "ES256" });
  return payload;
}

const endpointOf = (name: string) => `${PUSH_ORIGIN}/devices/${name}`;

type Subscribe = { standard?: boolean; alerts?: Record<string, boolean>; policy?: string; endpoint?: string };

const ALL_ALERTS = { mention: true, favourite: true, follow: true, reblog: true, poll: true, status: true };

function subscriptionOf(client: Client, { standard, alerts, policy, endpoint }: Subscribe = {}) {
  return {
    subscription: {
      endpoint: endpoint ?? endpointOf("phone"),
      keys: { p256dh: base64url.encode(client.p256dh), auth: base64url.encode(client.auth) },
      ...(standard === undefined ? {} : { standard }),
    },
    data: { alerts: alerts ?? ALL_ALERTS, ...(policy === undefined ? {} : { policy }) },
  };
}

const subscribe = (who: Member, client: Client, more: Subscribe = {}) =>
  ok<WebPushSubscription>(SUBSCRIPTION, { token: who.token, json: subscriptionOf(client, more) });

const publish = (who: Member, status: string, more: Doc = {}) =>
  ok<Status>("/api/v1/statuses", { token: who.token, json: { status, ...more } });

const queuedPushes = (): PushMessage[] => (remote.queued.splice(0) as unknown[]).filter(isPushMessage);

type Consumed = { acked: number; retriedAfter: (number | undefined)[] };

async function consume(messages: PushMessage[], bindings = pushEnv, attempts = 1): Promise<Consumed> {
  const outcome: Consumed = { acked: 0, retriedAfter: [] };
  const batch = messages.map((body, index) => ({
    id: `push-${index}`,
    body,
    attempts,
    ack: () => outcome.acked++,
    retry: (options?: QueueRetryOptions) => outcome.retriedAfter.push(options?.delaySeconds),
  }));
  await worker.queue({ messages: batch } as unknown as MessageBatch, bindings);
  return outcome;
}

async function pushed(): Promise<Request[]> {
  await consume(queuedPushes());
  return pushService.received.splice(0);
}

async function inbox(name: string, activity: Doc): Promise<void> {
  const request = new Request(`${ORIGIN}/ap/inbox`, {
    method: "POST",
    headers: AP_JSON,
    body: JSON.stringify({ "@context": AS, actor: actorUri(name), ...activity }),
  });
  const signed = await signRequest(request, remote.keys.privateKey, new URL(`${actorUri(name)}#main-key`));
  const response = await worker.fetch(
    signed as Request<unknown, IncomingRequestCfProperties>,
    pushEnv,
    {} as ExecutionContext,
  );
  expect(response.status, String(activity.id)).toBe(202);
}

const latestNotification = async (who: Member, type: string) =>
  (await ok<Notification[]>(`/api/v1/notifications?types[]=${type}&limit=1`, { token: who.token }))[0];

const follow = (who: Member, targetId: string) =>
  ok<Relationship>(`/api/v1/accounts/${targetId}/follow`, { token: who.token, method: "POST" });

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "Push Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow push",
    created_at: Date.now(),
  });
  remote = await installRemote();
  const remoteFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== PUSH_ORIGIN) {
      return remoteFetch(input, init);
    }
    pushService.received.push(request);
    return pushService.down
      ? Promise.reject(new TypeError("network down"))
      : Promise.resolve(new Response(null, { status: pushService.status }));
  });
  addActor(remote, "rita");
  addActor(remote, "sam");
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
  await ok("/api/v1/accounts/update_credentials", {
    token: ben.token,
    method: "PATCH",
    json: { display_name: "Ben B" },
  });
  expect(await follow(alice, ben.id)).toMatchObject({ following: true });
  expect(await follow(cara, alice.id)).toMatchObject({ following: true });
  await inbox("sam", { id: `${REMOTE}/activities/sam-follows-alice`, type: "Follow", object: alice.uri });
  remote.queued.splice(0);
});

beforeEach(async () => {
  pushService.status = 201;
  pushService.down = false;
  pushService.received.splice(0);
  remote.queued.splice(0);
  for (const who of [alice, ben, cara]) {
    await api(SUBSCRIPTION, { token: who.token, method: "DELETE" });
  }
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the VAPID key", () => {
  const { x, y, d } = VAPID_JWK;
  const unusable: [string, string | undefined][] = [
    ["no secret", undefined],
    ["not JSON", "{"],
    ["null", "null"],
    ["the public half alone", JSON.stringify(VAPID_PUBLIC_JWK)],
    ["a short private scalar", JSON.stringify({ ...VAPID_JWK, d: d.slice(0, 20) })],
    ["a short coordinate", JSON.stringify({ ...VAPID_JWK, x: x.slice(0, 20) })],
    ["a coordinate that is no base64url", JSON.stringify({ ...VAPID_JWK, y: `${y.slice(0, 42)}*` })],
    ["another curve", JSON.stringify({ ...VAPID_JWK, crv: "P-384" })],
    ["another key type", JSON.stringify({ ...VAPID_JWK, kty: "OKP" })],
  ];

  it("is read from a whole P-256 private JWK alone", () => {
    expect(vapidKeys(JSON.stringify(VAPID_JWK))).toEqual({ jwk: VAPID_JWK, publicKey: VAPID_PUBLIC_KEY });
    const point = base64url.decode(VAPID_PUBLIC_KEY);
    expect([point.length, point[0]]).toEqual([65, 0x04]);
    for (const [name, raw] of unusable) {
      expect(vapidKeys(raw), name).toBeNull();
    }
  });

  it("is advertised by the instance and to each app only when it is usable", async () => {
    const register = { client_name: "Push app", redirect_uris: "urn:ietf:wg:oauth:2.0:oob", scopes: "read push" };
    const appToken = await tokenFor(null, "read");
    type Instance = { configuration: { vapid?: { public_key: string }; urls: Doc; statuses: Doc } };

    const instance = await ok<Instance>("/api/v2/instance");
    expect(instance.configuration.vapid).toEqual({ public_key: VAPID_PUBLIC_KEY });
    expect(instance.configuration).toMatchObject({ urls: { streaming: "wss://kopje.test" }, statuses: {} });
    expect(await ok<Doc>("/api/v1/apps", { json: register })).toMatchObject({ vapid_key: VAPID_PUBLIC_KEY });
    expect(await ok<Doc>("/api/v1/apps/verify_credentials", { token: appToken })).toMatchObject({
      name: "Push Client",
      vapid_key: VAPID_PUBLIC_KEY,
    });

    for (const [name, raw] of unusable) {
      const bindings = withVapid(raw);
      const bare = await ok<Instance>("/api/v2/instance", { env: bindings });
      expect(bare.configuration, name).not.toHaveProperty("vapid");
      expect(bare.configuration, name).toMatchObject({ urls: { streaming: "wss://kopje.test" } });
      expect(await ok<Doc>("/api/v1/apps", { json: register, env: bindings }), name).not.toHaveProperty("vapid_key");
      const verified = await ok<Doc>("/api/v1/apps/verify_credentials", { token: appToken, env: bindings });
      expect(verified, name).not.toHaveProperty("vapid_key");
    }
  });
});

describe("push subscriptions", () => {
  const METHODS = ["POST", "GET", "PUT", "DELETE"];

  it("takes a user's token with the push scope alone", async () => {
    const client = await newClient();
    const readWrite = await tokenFor(alice.id, "read write follow");
    const appOwn = await tokenFor(null, "push");
    for (const method of METHODS) {
      const json = method === "GET" || method === "DELETE" ? undefined : subscriptionOf(client);
      expect(await refused(SUBSCRIPTION, { method, json }), method).toEqual([401, "The access token is invalid"]);
      expect(await refused(SUBSCRIPTION, { method, json, token: "unknown" }), method).toEqual([
        401,
        "The access token is invalid",
      ]);
      for (const token of [readWrite, appOwn]) {
        expect(await refused(SUBSCRIPTION, { method, json, token }), method).toEqual([
          403,
          "This action is outside the authorized scopes",
        ]);
      }
    }
    expect(await store().pushSubscription({ kind: "read", tokenHash: await sha256Hex(readWrite) })).toBeNull();
  });

  it("keeps one subscription for each token, read and deleted through that token", async () => {
    const client = await newClient();
    const { token } = alice;
    expect(await refused(SUBSCRIPTION, { token })).toEqual([404, "Record not found"]);

    const created = await subscribe(alice, client, { standard: true, alerts: { mention: true, follow: false } });
    expect(created).toEqual({
      id: expect.stringMatching(/^[0-9]+$/),
      endpoint: endpointOf("phone"),
      standard: true,
      alerts: { mention: true, follow: false },
      policy: "all",
      server_key: VAPID_PUBLIC_KEY,
    });
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(created);

    const tokenHash = await sha256Hex(token);
    const stored = (await store().pushSubscription({ kind: "read", tokenHash })) as StoredPush;
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(stored).toMatchObject({
      id: created.id,
      keys: { p256dh: base64url.encode(client.p256dh), auth: base64url.encode(client.auth) },
      token_sealed: expect.stringMatching(/^[\w-]{40,}$/),
    });

    const second = await tokenFor(alice.id, "push");
    expect(await refused(SUBSCRIPTION, { token: second })).toEqual([404, "Record not found"]);
    const tablet = { endpoint: endpointOf("tablet") };
    const other = await ok<WebPushSubscription>(SUBSCRIPTION, { token: second, json: subscriptionOf(client, tablet) });
    expect(other.endpoint).toBe(endpointOf("tablet"));
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(created);

    expect(await ok<Doc>(SUBSCRIPTION, { token, method: "DELETE" })).toEqual({});
    expect(await refused(SUBSCRIPTION, { token })).toEqual([404, "Record not found"]);
    expect(await ok<Doc>(SUBSCRIPTION, { token, method: "DELETE" })).toEqual({});
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token: second })).toEqual(other);
    await api(SUBSCRIPTION, { token: second, method: "DELETE" });
  });

  it("reads keys in either base64 alphabet, as a form or as JSON, and replaces the token's subscription", async () => {
    const client = await newClient();
    const first = await subscribe(alice, client, { standard: true });
    const form = {
      "subscription[endpoint]": endpointOf("desktop"),
      "subscription[keys][p256dh]": standardBase64(client.p256dh),
      "subscription[keys][auth]": standardBase64(client.auth),
      "data[alerts][mention]": "true",
      "data[alerts][follow]": "0",
      "data[alerts][admin.sign_up]": "1",
      "data[alerts][poll]": "",
      "data[alerts][unknown]": "true",
      "data[policy]": "followed",
    };
    expect(form["subscription[keys][auth]"]).toMatch(/=$/);
    const second = await ok<WebPushSubscription>(SUBSCRIPTION, { token: alice.token, form });
    expect(second).toEqual({
      id: expect.any(String),
      endpoint: endpointOf("desktop"),
      standard: false,
      alerts: { mention: true, follow: false, "admin.sign_up": true },
      policy: "followed",
      server_key: VAPID_PUBLIC_KEY,
    });
    expect(BigInt(second.id)).toBeGreaterThan(BigInt(first.id));
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token: alice.token })).toEqual(second);
    const stored = await store().pushSubscription({ kind: "read", tokenHash: await sha256Hex(alice.token) });
    expect(stored?.keys).toEqual({ p256dh: base64url.encode(client.p256dh), auth: base64url.encode(client.auth) });

    const asForm = { ...form, "subscription[standard]": "true" };
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token: alice.token, form: asForm })).toMatchObject({
      standard: true,
    });
    for (const policy of ["all", "followed", "follower", "none"]) {
      expect(await subscribe(alice, client, { policy })).toMatchObject({ policy });
    }
  });

  it("replaces a subscription's alerts and policy, keeping the rest", async () => {
    const client = await newClient();
    const { token } = ben;
    const update = { data: { alerts: { favourite: true, reblog: "false" }, policy: "follower" } };
    expect(await refused(SUBSCRIPTION, { token, method: "PUT", json: update })).toEqual([404, "Record not found"]);

    const created = await subscribe(ben, client, { standard: true, alerts: { mention: true }, policy: "none" });
    const tokenHash = await sha256Hex(token);
    const before = await store().pushSubscription({ kind: "read", tokenHash });
    const updated = await ok<WebPushSubscription>(SUBSCRIPTION, { token, method: "PUT", json: update });
    expect(updated).toEqual({ ...created, alerts: { favourite: true, reblog: false }, policy: "follower" });
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(updated);
    expect(await store().pushSubscription({ kind: "read", tokenHash })).toEqual({
      ...before,
      alerts: { favourite: true, reblog: false },
      policy: "follower",
    });

    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token, method: "PUT", json: {} })).toEqual({
      ...created,
      alerts: {},
      policy: "all",
    });
    const unlisted = { data: { policy: "everyone" } };
    expect(await refused(SUBSCRIPTION, { token, method: "PUT", json: unlisted })).toEqual([
      422,
      "Validation failed: Policy is not included in the list",
    ]);
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toMatchObject({ alerts: {}, policy: "all" });
  });

  it("refuses a subscription that is incomplete, that names no public https endpoint, or whose keys are not a client's", async () => {
    const client = await newClient();
    const { token } = alice;
    const valid = subscriptionOf(client);
    const post = (json: unknown) => refused(SUBSCRIPTION, { token, json });
    const MISSING = [400, "param is missing or the value is empty or invalid: subscription"];

    const { endpoint, keys } = valid.subscription;
    expect(await post({})).toEqual(MISSING);
    expect(await post({ data: valid.data })).toEqual(MISSING);
    expect(await post({ subscription: { keys } })).toEqual(MISSING);
    expect(await post({ subscription: { endpoint: "", keys } })).toEqual(MISSING);
    expect(await post({ subscription: { endpoint } })).toEqual(MISSING);
    expect(await post({ subscription: { endpoint, keys: { p256dh: keys.p256dh } } })).toEqual(MISSING);
    expect(await post({ subscription: { endpoint, keys: { auth: keys.auth, p256dh: "" } } })).toEqual(MISSING);

    const endpoints = [
      "not a url",
      "http://push.example/devices/phone",
      "https://203.0.113.7/devices/phone",
      "https://10.0.0.1/devices/phone",
      "https://[::1]/devices/phone",
      "https://localhost/devices/phone",
      "https://push.localhost/devices/phone",
      "https://intranet/devices/phone",
      "https://user:secret@push.example/devices/phone",
      "https://push.example/devices/phone#fragment",
      "https://push.example:8443/devices/phone",
      `${PUSH_ORIGIN}/${"a".repeat(2048)}`,
    ];
    for (const endpoint of endpoints) {
      expect(await post({ subscription: { endpoint, keys } }), endpoint.slice(0, 60)).toEqual([
        422,
        "Validation failed: Endpoint is invalid",
      ]);
    }
    const longest = `${PUSH_ORIGIN}/${"a".repeat(2048 - PUSH_ORIGIN.length - 1)}`;
    expect(longest).toHaveLength(2048);
    expect(
      await ok<WebPushSubscription>(SUBSCRIPTION, { token, json: { subscription: { endpoint: longest, keys } } }),
    ).toMatchObject({ endpoint: longest, alerts: {}, policy: "all", standard: false });

    const offCurve = base64url.encode(Uint8Array.of(0x04, ...new Uint8Array(64).fill(1)));
    const compressed = base64url.encode(Uint8Array.of(0x02, ...client.p256dh.slice(1, 33)));
    for (const p256dh of [offCurve, compressed, base64url.encode(client.p256dh.slice(0, 64)), "****"]) {
      expect(await post({ subscription: { endpoint, keys: { ...keys, p256dh } } }), p256dh).toEqual([
        422,
        "Validation failed: Key p256dh is invalid",
      ]);
    }
    const longSecret = base64url.encode(new Uint8Array(17));
    for (const auth of [base64url.encode(client.auth.slice(0, 15)), longSecret, "****"]) {
      expect(await post({ subscription: { endpoint, keys: { ...keys, auth } } }), auth).toEqual([
        422,
        "Validation failed: Key auth is invalid",
      ]);
    }
    expect(await post({ ...valid, data: { policy: "everyone" } })).toEqual([
      422,
      "Validation failed: Policy is not included in the list",
    ]);

    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toMatchObject({ endpoint: longest });
  });

  it("answers 404 without a VAPID key, and still deletes", async () => {
    const client = await newClient();
    const { token } = alice;
    const created = await subscribe(alice, client);
    const json = subscriptionOf(client);
    expect(await refused(SUBSCRIPTION, { token, json, env: plainEnv })).toEqual([404, "Record not found"]);
    expect(await refused(SUBSCRIPTION, { token, env: plainEnv })).toEqual([404, "Record not found"]);
    expect(await refused(SUBSCRIPTION, { token, method: "PUT", json, env: plainEnv })).toEqual([
      404,
      "Record not found",
    ]);
    expect(await refused(SUBSCRIPTION, { method: "DELETE", env: plainEnv })).toEqual([
      401,
      "The access token is invalid",
    ]);
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(created);

    expect(await ok<Doc>(SUBSCRIPTION, { token, method: "DELETE", env: plainEnv })).toEqual({});
    expect(await refused(SUBSCRIPTION, { token })).toEqual([404, "Record not found"]);
  });

  it("deletes a subscription with its token, revoked by the app or with the app's authorization", async () => {
    const client = await newClient();
    const register = { client_name: "Revoking app", redirect_uris: "urn:ietf:wg:oauth:2.0:oob", scopes: "read push" };
    const app = await ok<{ client_id: string; client_secret: string }>("/api/v1/apps", { json: register });
    const wanted = { type: "mention", actorId: ben.id } as const;
    const targets = async () => (await store().pushTargets(alice.id, wanted)).map((target) => target.tokenHash);

    const revoked = await tokenFor(alice.id, "read push", app.client_id);
    const unauthorized = await tokenFor(alice.id, "read push", app.client_id);
    for (const token of [revoked, unauthorized]) {
      await ok(SUBSCRIPTION, { token, json: subscriptionOf(client) });
    }
    const hashes = [await sha256Hex(revoked), await sha256Hex(unauthorized)];
    expect((await targets()).toSorted()).toEqual(hashes.toSorted());

    const form = { client_id: app.client_id, client_secret: app.client_secret, token: revoked };
    expect(await ok<Doc>("/oauth/revoke", { form })).toEqual({});
    expect(await refused(SUBSCRIPTION, { token: revoked })).toEqual([401, "The access token is invalid"]);
    expect(await targets()).toEqual([hashes[1]]);

    await store().revoke({ accountId: alice.id, clientId: app.client_id });
    expect(await refused(SUBSCRIPTION, { token: unauthorized })).toEqual([401, "The access token is invalid"]);
    expect(await targets()).toEqual([]);

    await publish(ben, `@${alice.username} nobody is listening`);
    expect(queuedPushes()).toEqual([]);
  });
});

describe("push delivery", () => {
  it("pushes a mention as RFC 8291 aes128gcm, signed with VAPID, with Mastodon's payload", async () => {
    const client = await newClient();
    const subscription = await subscribe(alice, client, { standard: true });
    const benAccount = await ok<Account>(`/api/v1/accounts/${ben.id}`);
    await publish(ben, `@${alice.username} lunch at noon?`);

    const queued = queuedPushes();
    expect(queued).toEqual([
      {
        kind: "web-push",
        domain: "kopje.test",
        tokenHash: await sha256Hex(alice.token),
        subscriptionId: subscription.id,
        endpoint: endpointOf("phone"),
        p256dh: base64url.encode(client.p256dh),
        auth: base64url.encode(client.auth),
        standard: true,
        tokenSealed: expect.any(String),
        content: expect.any(Object),
      },
    ]);
    expect(JSON.stringify(queued)).not.toContain(alice.token);
    expect(await consume(queued)).toEqual({ acked: 1, retriedAfter: [] });

    const [request, ...rest] = pushService.received.splice(0);
    expect(rest).toEqual([]);
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe(endpointOf("phone"));
    const headers = Object.fromEntries(request?.headers ?? []);
    expect(headers).toMatchObject({
      "content-type": "application/octet-stream",
      "content-encoding": "aes128gcm",
      ttl: "172800",
      urgency: "normal",
    });
    expect(headers).not.toHaveProperty("crypto-key");
    expect(headers).not.toHaveProperty("encryption");
    const [, jwt, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(headers.authorization ?? "") ?? [];
    expect(key).toBe(VAPID_PUBLIC_KEY);
    const claims = await vapidClaims(jwt ?? "");
    expect(claims).toMatchObject({ aud: PUSH_ORIGIN, sub: "https://kopje.test/" });
    const lifetime = Number(claims.exp) - Date.now() / 1000;
    expect(lifetime).toBeGreaterThan(0);
    expect(lifetime).toBeLessThanOrEqual(24 * 60 * 60);

    const notification = await latestNotification(alice, "mention");
    expect(notification?.account.id).toBe(ben.id);
    expect(await readPush(client, request as Request)).toEqual({
      access_token: alice.token,
      preferred_locale: "en",
      notification_id: notification?.id,
      notification_type: "mention",
      icon: benAccount.avatar_static,
      title: "You were mentioned by Ben B",
      body: `@${alice.username} lunch at noon?`,
    });
    expect(benAccount.avatar_static).toMatch(/^https:\/\/kopje\.test\//);
  });

  it("pushes what another server's actors do as the aesgcm draft, to each subscription of the account", async () => {
    const phone = await newClient();
    const tablet = await newClient();
    await subscribe(alice, phone, { standard: false });
    const second = await tokenFor(alice.id, "read push");
    const onTablet = subscriptionOf(tablet, { standard: true, endpoint: endpointOf("tablet") });
    await ok(SUBSCRIPTION, { token: second, json: onTablet });
    const status = await publish(alice, "The hidden part", { spoiler_text: "Spoilers ahead" });
    queuedPushes();

    await inbox("rita", { id: `${REMOTE}/activities/like-spoiler`, type: "Like", object: status.uri });
    const rita = await ok<Account>("/api/v1/accounts/lookup?acct=rita@remote.example");
    const requests = await pushed();
    expect(requests.map((request) => request.url).toSorted()).toEqual([endpointOf("phone"), endpointOf("tablet")]);
    const legacy = requests.find((request) => request.url === endpointOf("phone")) as Request;
    const standard = requests.find((request) => request.url === endpointOf("tablet")) as Request;

    const headers = Object.fromEntries(legacy.headers);
    expect(headers).toMatchObject({
      "content-type": "application/octet-stream",
      "content-encoding": "aesgcm",
      ttl: "172800",
      urgency: "normal",
      encryption: expect.stringMatching(/^salt=[\w-]{22}$/),
    });
    const [, senderKey, serverKey] = /^dh=([\w-]+);p256ecdsa=([\w-]+)$/.exec(headers["crypto-key"] ?? "") ?? [];
    expect(base64url.decode(senderKey ?? "")).toHaveLength(65);
    expect(serverKey).toBe(VAPID_PUBLIC_KEY);
    const [, jwt] = /^WebPush ([\w.-]+)$/.exec(headers.authorization ?? "") ?? [];
    expect(await vapidClaims(jwt ?? "")).toMatchObject({ aud: PUSH_ORIGIN, sub: "https://kopje.test/" });

    const favourite = await latestNotification(alice, "favourite");
    const payload = {
      preferred_locale: "en",
      notification_id: favourite?.id,
      notification_type: "favourite",
      icon: rita.avatar_static,
      title: "Remote rita favorited your post",
      body: "Spoilers ahead",
    };
    expect(await readPush(phone, legacy)).toEqual({ access_token: alice.token, ...payload });
    expect(standard.headers.get("content-encoding")).toBe("aes128gcm");
    expect(await readPush(tablet, standard)).toEqual({ access_token: second, ...payload });
    await expect(readPush(tablet, legacy)).rejects.toMatchObject({ name: "OperationError" });
    await api(SUBSCRIPTION, { token: second, method: "DELETE" });

    await inbox("rita", { id: `${REMOTE}/activities/follow-alice`, type: "Follow", object: alice.uri });
    const [followed, ...none] = await pushed();
    expect(none).toEqual([]);
    expect(await readPush(phone, followed as Request)).toEqual({
      access_token: alice.token,
      preferred_locale: "en",
      notification_id: (await latestNotification(alice, "follow"))?.id,
      notification_type: "follow",
      icon: rita.avatar_static,
      title: "Remote rita is now following you",
      body: "About rita",
    });

    const long = `Paragraph &amp; one ${"é".repeat(150)}`;
    const noteId = `${REMOTE}/users/rita/statuses/long`;
    await inbox("rita", {
      id: `${noteId}/activity`,
      type: "Create",
      object: {
        id: noteId,
        type: "Note",
        attributedTo: actorUri("rita"),
        content: `<p>Hello <span class="h-card">@alice</span></p><p>${long}</p>`,
        published: new Date().toISOString(),
        to: [PUBLIC],
        cc: [alice.uri],
        tag: [{ type: "Mention", href: alice.uri, name: `@${alice.username}@kopje.test` }],
      },
    });
    const [mentioned] = await pushed();
    const told = await readPush(phone, mentioned as Request);
    expect(told).toMatchObject({ notification_type: "mention", title: "You were mentioned by Remote rita" });
    const start = "Hello @alice\nParagraph & one ";
    expect(told.body).toBe(`${start}${"é".repeat(137 - start.length)}...`);
    expect([...String(told.body)]).toHaveLength(140);

    const plain = await publish(alice, "Worth sharing");
    queuedPushes();
    await inbox("rita", {
      id: `${REMOTE}/activities/boost-plain`,
      type: "Announce",
      object: plain.uri,
      to: [PUBLIC],
      cc: [alice.uri],
      published: new Date().toISOString(),
    });
    const [boosted] = await pushed();
    expect(await readPush(phone, boosted as Request)).toMatchObject({
      notification_type: "reblog",
      title: "Remote rita boosted your post",
      body: "Worth sharing",
    });
  });

  it("pushes the end of a poll from the Cron", async () => {
    const client = await newClient();
    const voter = await newClient();
    await subscribe(alice, client, { standard: true });
    await subscribe(cara, voter, { endpoint: endpointOf("cara") });
    const poll = { options: ["Now", "Later"], expires_in: 300 };
    const status = await publish(alice, "When do we ship?", { poll });
    await ok(`/api/v1/polls/${status.id}/votes`, { token: cara.token, json: { choices: [0] } });
    await worker.scheduled({} as ScheduledController, pushEnv);
    expect(queuedPushes()).toEqual([]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5 * MINUTE + 1000);
    await worker.scheduled({} as ScheduledController, pushEnv);
    const requests = await pushed();
    expect(requests.map((request) => request.url).toSorted()).toEqual([endpointOf("cara"), endpointOf("phone")]);
    const toAuthor = requests.find((request) => request.url === endpointOf("phone")) as Request;
    const toVoter = requests.find((request) => request.url === endpointOf("cara")) as Request;
    const payload = {
      preferred_locale: "en",
      notification_type: "poll",
      icon: (await ok<Account>(`/api/v1/accounts/${alice.id}`)).avatar_static,
      title: `A poll by ${alice.username} has ended`,
      body: "When do we ship?",
    };
    expect(await readPush(client, toAuthor)).toEqual({
      access_token: alice.token,
      notification_id: (await latestNotification(alice, "poll"))?.id,
      ...payload,
    });
    expect(toVoter.headers.get("content-encoding")).toBe("aesgcm");
    expect(await readPush(voter, toVoter)).toEqual({
      access_token: cara.token,
      notification_id: (await latestNotification(cara, "poll"))?.id,
      ...payload,
    });

    await worker.scheduled({} as ScheduledController, pushEnv);
    expect(queuedPushes()).toEqual([]);
  });

  it("pushes only the types a subscription has alerts for", async () => {
    const client = await newClient();
    await subscribe(alice, client, { alerts: { mention: false, favourite: true } });
    const status = await publish(alice, "Like this one");
    await publish(ben, `@${alice.username} no alert for this`);
    expect((await latestNotification(alice, "mention"))?.status?.content).toContain("no alert for this");
    expect(queuedPushes()).toEqual([]);

    await ok(`/api/v1/statuses/${status.id}/favourite`, { token: ben.token, method: "POST" });
    expect(queuedPushes().map((message) => message.content.notification_type)).toEqual(["favourite"]);

    const update = { data: { alerts: { mention: true } } };
    await ok(SUBSCRIPTION, { token: alice.token, method: "PUT", json: update });
    await ok(`/api/v1/statuses/${status.id}/favourite`, { token: cara.token, method: "POST" });
    expect(queuedPushes()).toEqual([]);
    await publish(ben, `@${alice.username} an alert for this`);
    expect(queuedPushes().map((message) => message.content)).toMatchObject([
      { notification_type: "mention", title: "You were mentioned by Ben B" },
    ]);
  });

  it("pushes from the accounts a subscription's policy admits", async () => {
    const client = await newClient();
    const admitted: [string, string[]][] = [
      ["all", ["ben", "cara", "sam"]],
      ["followed", ["ben"]],
      ["follower", ["cara", "sam"]],
      ["none", []],
    ];
    const samId = (await ok<Account>("/api/v1/accounts/lookup?acct=sam@remote.example")).id;
    const relationships = `/api/v1/accounts/relationships?id[]=${samId}`;
    expect(await ok<Relationship[]>(relationships, { token: alice.token })).toMatchObject([
      { followed_by: true, following: false },
    ]);
    for (const [policy, expected] of admitted) {
      await subscribe(alice, client, { policy });
      await publish(ben, `@${alice.username} from ben under ${policy}`);
      await publish(cara, `@${alice.username} from cara under ${policy}`);
      const noteId = `${REMOTE}/users/sam/statuses/policy-${policy}`;
      await inbox("sam", {
        id: `${noteId}/activity`,
        type: "Create",
        object: {
          id: noteId,
          type: "Note",
          attributedTo: actorUri("sam"),
          content: `<p>from sam under ${policy}</p>`,
          published: new Date().toISOString(),
          to: [PUBLIC],
          cc: [alice.uri],
          tag: [{ type: "Mention", href: alice.uri, name: `@${alice.username}@kopje.test` }],
        },
      });
      const senders = queuedPushes().map((message) => / from (\w+) under /.exec(` ${message.content.body}`)?.[1] ?? "");
      expect(senders.toSorted(), policy).toEqual(expected);
    }
  });

  it("pushes no notification a filter hides in the notifications", async () => {
    const client = await newClient();
    await subscribe(alice, client);
    const filter = (title: string, more: Doc) =>
      ok<{ id: string }>("/api/v2/filters", { token: alice.token, json: { title, ...more } });
    const hidden = await filter("Hidden", {
      context: ["notifications"],
      filter_action: "hide",
      keywords_attributes: [{ keyword: "durian" }],
    });
    await filter("Warned", {
      context: ["notifications"],
      filter_action: "warn",
      keywords_attributes: [{ keyword: "mango" }],
    });
    await filter("Hidden at home", {
      context: ["home"],
      filter_action: "hide",
      keywords_attributes: [{ keyword: "papaya" }],
    });

    await publish(ben, `@${alice.username} durian again`);
    expect(queuedPushes()).toEqual([]);
    await publish(ben, `@${alice.username} mango instead`);
    await publish(ben, `@${alice.username} papaya too`);
    expect(queuedPushes().map((message) => message.content.body)).toEqual([
      `@${alice.username} mango instead`,
      `@${alice.username} papaya too`,
    ]);

    await ok(`/api/v2/filters/${hidden.id}`, { token: alice.token, method: "DELETE" });
    await publish(ben, `@${alice.username} durian once more`);
    expect(queuedPushes()).toHaveLength(1);
  });

  it("ends a subscription its push service no longer knows, unless the token has a newer one", async () => {
    const client = await newClient();
    const { token } = alice;
    const first = await subscribe(alice, client);
    await publish(ben, `@${alice.username} first`);
    const stale = queuedPushes();
    expect(stale.map((message) => message.subscriptionId)).toEqual([first.id]);

    const second = await subscribe(alice, client, { endpoint: endpointOf("renewed") });
    pushService.status = 410;
    expect(await consume(stale)).toEqual({ acked: 1, retriedAfter: [] });
    expect(pushService.received.splice(0).map((request) => request.url)).toEqual([endpointOf("phone")]);
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(second);

    await publish(ben, `@${alice.username} second`);
    for (const status of [404, 403, 400]) {
      pushService.status = status;
      await subscribe(alice, client);
      await publish(ben, `@${alice.username} answered ${status}`);
      const queued = queuedPushes();
      expect(await consume(queued.slice(-1)), String(status)).toEqual({ acked: 1, retriedAfter: [] });
      expect(await refused(SUBSCRIPTION, { token }), String(status)).toEqual([404, "Record not found"]);
    }
    await publish(ben, `@${alice.username} nobody left`);
    expect(queuedPushes()).toEqual([]);
  });

  it("retries a push its push service may yet take, and keeps the subscription", async () => {
    const client = await newClient();
    const { token } = alice;
    const subscription = await subscribe(alice, client, { standard: true });
    await publish(ben, `@${alice.username} later then`);
    const queued = queuedPushes();
    expect(queued).toHaveLength(1);

    const attempts: [number, number, number][] = [
      [503, 1, 30],
      [500, 2, 60],
      [429, 3, 120],
      [408, 20, 3600],
    ];
    for (const [status, attempt, delay] of attempts) {
      pushService.status = status;
      expect(await consume(queued, pushEnv, attempt), String(status)).toEqual({ acked: 0, retriedAfter: [delay] });
    }
    pushService.down = true;
    expect(await consume(queued)).toEqual({ acked: 0, retriedAfter: [30] });
    expect(pushService.received.splice(0)).toHaveLength(5);
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(subscription);

    pushService.down = false;
    pushService.status = 201;
    expect(await consume(queued)).toEqual({ acked: 1, retriedAfter: [] });
    const [request] = pushService.received.splice(0);
    expect(await readPush(client, request as Request)).toMatchObject({
      access_token: token,
      body: `@${alice.username} later then`,
    });
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(subscription);
  });

  it("sends nothing it cannot sign or unseal, and ends a subscription whose endpoint it may not reach", async () => {
    const client = await newClient();
    const { token } = alice;
    const subscription = await subscribe(alice, client);
    await publish(ben, `@${alice.username} sealed`);
    const [message] = queuedPushes();
    if (message === undefined) {
      throw new Error("no push was queued");
    }

    expect(await consume([message], plainEnv)).toEqual({ acked: 1, retriedAfter: [] });
    const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ])) as CryptoKeyPair;
    const rotated = withVapid(JSON.stringify(await crypto.subtle.exportKey("jwk", other.privateKey)));
    expect(await consume([message], rotated)).toEqual({ acked: 1, retriedAfter: [] });
    const moved = { ...message, tokenHash: await sha256Hex(ben.token) };
    expect(await consume([moved])).toEqual({ acked: 1, retriedAfter: [] });
    expect(pushService.received).toEqual([]);
    expect(await ok<WebPushSubscription>(SUBSCRIPTION, { token })).toEqual(subscription);

    await api("/api/v1/statuses", { token: ben.token, json: { status: `@${alice.username} unsigned` }, env: plainEnv });
    expect(queuedPushes()).toEqual([]);

    const inward = { ...message, endpoint: "https://10.0.0.1/devices/phone" };
    expect(await consume([inward])).toEqual({ acked: 1, retriedAfter: [] });
    expect(pushService.received).toEqual([]);
    expect(await refused(SUBSCRIPTION, { token })).toEqual([404, "Record not found"]);
  });

  it("fits a payload into one push record by leaving out the icon, then the end of the title", () => {
    const content = {
      notification_id: "1",
      notification_type: "mention",
      preferred_locale: "en",
      icon: `https://remote.example/${"a".repeat(2000)}`,
      title: "You were mentioned by Rita",
      body: "é".repeat(140),
    } as const;
    const read = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as Doc;
    expect(read(pushPlaintext("token", content))).toEqual({ access_token: "token", ...content });

    const bare = { ...content, icon: "" };
    const wide = pushPlaintext("token", { ...content, icon: `${content.icon}${"b".repeat(2000)}` });
    expect(wide.length).toBeLessThanOrEqual(MAX_PUSH_PLAINTEXT);
    expect(read(wide)).toEqual({ access_token: "token", ...bare });

    const title = `You were mentioned by ${"名".repeat(4000)}`;
    const cut = pushPlaintext("token", { ...content, title });
    expect(cut.length).toBeLessThanOrEqual(MAX_PUSH_PLAINTEXT);
    const shortened = read(cut);
    expect(shortened).toEqual({ access_token: "token", ...bare, title: shortened.title });
    expect(title.startsWith(String(shortened.title))).toBe(true);
    expect(String(shortened.title)).toMatch(/^You were mentioned by 名+$/);
  });
});

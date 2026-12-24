import { env, exports } from "cloudflare:workers";
import { expect, vi } from "vitest";

import type { AccountRow } from "../src/core/model";
import type { MediaAttachment, Status } from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { validateStreamFrame } from "./contracts";
import { assertStoreInvariants } from "./invariants";
import { call, type Jar, ORIGIN, OWNER_EMAIL } from "./support";

// The integration harness every workerd test file stands on: the one CoreStore, an instance set up with an OAuth app,
// local accounts with a token and a web session, and the requests they send. Every request goes through `call`, which
// holds each 200 JSON answer of the Mastodon API to its wire contract (test/contracts.ts), and every frame a streaming
// socket receives is held to its event's; `teardown` holds CoreStore's rows to the SQLite invariants
// (test/invariants.ts).

export const store = () => env.STORE.getByName("store");
export const KEK = "test-user-kek";
export const CLIENT_ID = "harness-client";
export const AS = "https://www.w3.org/ns/activitystreams";
export const MINUTE = 60_000;
const DEFAULT_SCOPES = "read write follow";

// 6x4.
export const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAN0lEQVR4nAXBgQAAMAzEwOAU4iGK8ziDKESwdgc4uFh8KEKcuLHxRSPUqVtbX7XCOeeePd/p+QG+ICSRjfsSsAAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
export const pngFile = (name = "a.png") => new File([PNG], name, { type: "image/png" });

export type Doc = Record<string, unknown>;

export const RFC7468_PEM =
  /^-----BEGIN PUBLIC KEY-----\n(?:[A-Za-z0-9+/]{64}\n)*[A-Za-z0-9+/]{1,64}={0,2}\n-----END PUBLIC KEY-----\n$/;

// A public key as Kopje 0.10 and 0.11.0 stored it: its base64 on one line, with no newline after the END line.
export function legacyPem(pem: string): string {
  const lines = pem.trim().split("\n");
  return [lines[0], lines.slice(1, -1).join(""), lines.at(-1)].join("\n");
}

// A local account with a token of the harness's app and the cookie jar of a signed-in browser.
export type Member = {
  id: string;
  username: string;
  email: string;
  url: string;
  uri: string;
  token: string;
  jar: Jar;
};

type Client = { name?: string; website?: string | null; scopes?: string };

// The instance as /setup leaves it, with the OAuth app the members' tokens are issued to.
export async function bootInstance(client: Client = {}): Promise<void> {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: client.name ?? "Harness Client",
    website: client.website ?? null,
    redirect_uris_json: "[]",
    scopes: client.scopes ?? DEFAULT_SCOPES,
    created_at: Date.now(),
  });
}

// A token of `clientId` for the account, or the app's own for null.
export async function tokenFor(
  accountId: string | null,
  scopes = DEFAULT_SCOPES,
  clientId = CLIENT_ID,
): Promise<string> {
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

type MemberOptions = {
  // The username is `local_<name>`, which no actor of the tests' other server shares; `exact` keeps the name itself.
  exact?: boolean;
  profile?: Partial<AccountRow>;
  scopes?: string;
};

// A local account as an invitation and a first sign-in make it.
export async function member(name: string, options: MemberOptions = {}): Promise<Member> {
  const username = options.exact === true ? name : `local_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = randomToken();
  const signedIn = await store().signIn(
    email,
    { token_hash: await sha256Hex(session), expires_at: Date.now() + 3_600_000 },
    await wrappedKey(KEK),
  );
  expect(signedIn, email).toBe(true);
  const id = (await store().account("username", username))?.id ?? "";
  if (options.profile !== undefined) {
    await store().updateProfile(id, options.profile);
  }
  return {
    id,
    username,
    email,
    url: `${ORIGIN}/@${username}`,
    uri: `${ORIGIN}/ap/users/${username}`,
    token: await tokenFor(id, options.scopes),
    jar: new Map([["__Host-kopje_session", session]]),
  };
}

export const bearer = (who: Pick<Member, "token">) => ({ authorization: `Bearer ${who.token}` });

// The JSON a GET answers 200 with, to `who` or to an anonymous reader.
export async function get<T>(path: string, who?: Member): Promise<T> {
  const response = await call(path, who === undefined ? {} : { headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

// The JSON a request with a JSON body answers 200 with.
export async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

// The ids a list endpoint answers with, in its order.
export const idsOf = async (path: string, who?: Member) =>
  (await get<{ id: string }[]>(path, who)).map((item) => item.id);

// The page a list's Link header names as the next one.
export function nextPage(response: Response): string {
  const next = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1] ?? "";
  expect(next).toContain("max_id=");
  return next.replace(ORIGIN, "");
}

export function publish(who: Member, status: string, more?: Doc): Promise<Status>;
export function publish(who: Member, status: string, visibility: string, more?: Doc): Promise<Status>;
export function publish(who: Member, status: string, named: string | Doc = {}, more: Doc = {}): Promise<Status> {
  const fields = typeof named === "string" ? { visibility: named, ...more } : named;
  return send<Status>("/api/v1/statuses", who, { status, ...fields });
}

// One step of `who` on a status: favourite, reblog, bookmark, pin, mute, or the undoing of one.
export const act = (who: Member, status: { id: string }, action: string) =>
  send<Status>(`/api/v1/statuses/${status.id}/${action}`, who);

export type Parts = Record<string, string | File>;

// An upload of the PNG unless `parts` names another file.
export async function upload(who: Member, parts: Parts = {}, path = "/api/v2/media"): Promise<MediaAttachment> {
  const response = await call(path, { multipart: { file: pngFile(), ...parts }, headers: bearer(who), origin: null });
  expect(response.status, path).toBe(200);
  return response.json<MediaAttachment>();
}

export type Frame = { stream?: string[]; event?: string; payload?: string; error?: string; status?: number };
export type Socket = { ws: WebSocket; take: (count: number) => Promise<Frame[]> };

// The frames that broke their wire contract (test/contracts.ts) since the last check. A listener cannot fail a test,
// so the next `take` of any socket and `teardown` do.
const brokenFrames: Error[] = [];

function failOnBrokenFrames(): void {
  const [first] = brokenFrames.splice(0);
  if (first !== undefined) {
    throw first;
  }
}

function heldToContract(frame: Frame): Frame {
  if (frame.error === undefined) {
    try {
      validateStreamFrame(frame);
    } catch (error) {
      brokenFrames.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return frame;
}

// The socket an upgrade answered with. `take` answers every frame received since the last take, once at least
// `count` have arrived. Every frame that is no refusal is held to its event's wire contract.
export function socketOf(response: Response): Socket {
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (ws === null) {
    throw new Error("the upgrade carries no socket");
  }
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    frames.push(heldToContract(JSON.parse(String(event.data)) as Frame));
  });
  const take = async (count: number) => {
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(count), { timeout: 5000 });
    failOnBrokenFrames();
    return frames.splice(0);
  };
  return { ws, take };
}

// A streaming socket of `who` on one stream.
export async function listen(who: Member, stream = "user"): Promise<Socket> {
  const url = `${ORIGIN}/api/v1/streaming?access_token=${who.token}&stream=${stream}`;
  return socketOf(await exports.default.fetch(new Request(url, { headers: { upgrade: "websocket" } })));
}

// Moves the clock on by `ms`; `vi.useRealTimers()` brings it back.
export function travel(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
}

// The Worker's scheduled handler, run through the runtime as the five-minute Cron Trigger runs it.
const cronTrigger = exports.default as unknown as { scheduled(options: { cron: string }): Promise<unknown> };
export const runCron = () => cronTrigger.scheduled({ cron: "*/5 * * * *" });

// What every integration file's afterAll ends with: the stubs come off, no streaming frame broke its contract
// untaken, and CoreStore's rows must agree with one another after everything the file did to them.
export async function teardown(): Promise<void> {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  failOnBrokenFrames();
  await assertStoreInvariants();
}

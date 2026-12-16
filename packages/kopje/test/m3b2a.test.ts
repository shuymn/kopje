import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import type {
  Account,
  CredentialAccount,
  CustomEmoji,
  MediaAttachment,
  Notification,
  Poll,
  Relationship,
  Status,
  StatusEdit,
} from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./m2a-support";
import { call, installOutbound, ORIGIN, type Outbound, OWNER_EMAIL, SERVICE_TOKEN, TEAM } from "./support";

// M3b-2a end to end on the one CoreStore an install has: polls and the votes in them, here and on other servers,
// scheduled statuses and the Cron that publishes them, and the instance's custom emojis.

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "m3b2a-client";
const ADMIN_AUD = "a".repeat(64);
const AS = "https://www.w3.org/ns/activitystreams";
const TOOT = "http://joinmastodon.org/ns#";
const MINUTE = 60_000;

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; uri: string; token: string };
type Scheduled = {
  id: string;
  scheduled_at: string;
  params: {
    text: string;
    spoiler_text: string;
    sensitive: boolean;
    visibility: string;
    language: string | null;
    in_reply_to_id: string | null;
    media_ids: string[];
    poll: { options: string[]; expires_in: number; multiple: boolean; hide_totals: boolean } | null;
    idempotency: string | null;
  };
  media_attachments: MediaAttachment[];
};
type LocalEmoji = { shortcode: string; storage_key: string; category: string | null; visible_in_picker: boolean };

let remote: Remote;
let outbound: Outbound;
let alice: Member;
let ben: Member;
let cara: Member;

// 6x4.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAN0lEQVR4nAXBgQAAMAzEwOAU4iGK8ziDKESwdgc4uFh8KEKcuLHxRSPUqVtbX7XCOeeePd/p+QG+ICSRjfsSsAAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const pngFile = (name = "a.png") => new File([PNG], name, { type: "image/png" });

async function tokenFor(accountId: string, scopes: string): Promise<string> {
  const token = randomToken();
  await store().createToken({
    token_hash: await sha256Hex(token),
    client_id: CLIENT_ID,
    account_id: accountId,
    scopes,
    created_at: Date.now(),
  });
  return token;
}

async function member(name: string): Promise<Member> {
  const username = `m3b2a_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
  await store().signIn(email, session, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  return { id, username, uri: `${ORIGIN}/ap/users/${username}`, token: await tokenFor(id, "read write follow") };
}

const bearer = (who: Member) => ({ authorization: `Bearer ${who.token}` });

async function get<T>(path: string, who?: Member): Promise<T> {
  const response = await call(path, who === undefined ? {} : { headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

// The status and the error a refused request answers with.
async function refused(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<[number, string]> {
  const response = await call(path, { json, method, headers: bearer(who) });
  const { error } = await response.json<{ error?: string }>();
  return [response.status, error ?? ""];
}

const codeOf = async (path: string, who: Member | undefined, json?: unknown, method = "POST") =>
  (
    await call(path, {
      ...(json === undefined ? {} : { json }),
      method,
      headers: who === undefined ? {} : bearer(who),
    })
  ).status;

type Parts = Record<string, string | File>;

function multipart(path: string, parts: Parts, headers: Record<string, string>): Promise<Response> {
  const body = new FormData();
  for (const [name, value] of Object.entries(parts)) {
    body.append(name, value);
  }
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body }));
}

async function upload(who: Member): Promise<MediaAttachment> {
  const response = await multipart("/api/v2/media", { file: pngFile() }, bearer(who));
  expect(response.status).toBe(200);
  return response.json<MediaAttachment>();
}

const publish = (who: Member, status: string, more: Doc = {}) =>
  send<Status>("/api/v1/statuses", who, { status, ...more });
const pollOf = (options: string[], more: Doc = {}) => ({ poll: { options, expires_in: 600, ...more } });
const ask = (who: Member, status: string, options: string[], more: Doc = {}, rest: Doc = {}) =>
  publish(who, status, { ...pollOf(options, more), ...rest });
const readPoll = (id: string, who?: Member) => get<Poll>(`/api/v1/polls/${id}`, who);
const vote = (id: string, who: Member, ...choices: number[]) =>
  send<Poll>(`/api/v1/polls/${id}/votes`, who, { choices });
const voteRefused = (id: string, who: Member, ...choices: number[]) =>
  refused(`/api/v1/polls/${id}/votes`, who, { choices });
const countsOf = (poll: Poll | null) => poll?.options.map((option) => option.votes_count);
// The account's notifications of the end of one poll.
const endsTold = async (who: Member, poll: { id: string }) =>
  (await get<Notification[]>("/api/v1/notifications?types[]=poll&limit=80", who)).filter(
    (notification) => notification.status?.id === poll.id,
  );

const sent = (): DeliveryMessage[] => remote.queued.splice(0);
// The one activity of a type among those queued since the last look, with the inboxes it goes to.
function sentOf(type: string): { activity: Doc; object: Doc; inboxes: string[] } {
  const messages = sent().filter((message) => message.activity.type === type);
  const [first] = messages;
  expect(new Set(messages.map((message) => message.activity.id)).size, type).toBe(1);
  const activity = first?.activity ?? {};
  return { activity, object: activity.object as Doc, inboxes: messages.map((message) => message.inboxUrl) };
}

const noteUri = (name: string, n: number | string) => `${REMOTE}/users/${name}/statuses/${n}`;
const choice = (name: string, totalItems: number) => ({
  type: "Note",
  name,
  replies: { type: "Collection", totalItems },
});

function question(name: string, n: number, more: Doc = {}): Doc & { id: string } {
  return {
    id: noteUri(name, n),
    type: "Question",
    attributedTo: actorUri(name),
    content: `<p>Question ${n} of ${name}</p>`,
    published: "2026-12-10T00:00:00Z",
    url: `${REMOTE}/@${name}/${n}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
}

async function inbox(name: string, activity: Doc): Promise<void> {
  const context = [AS, { toot: TOOT, votersCount: "toot:votersCount", Emoji: "toot:Emoji" }];
  const response = await deliverSigned(remote, name, { "@context": context, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const create = (name: string, object: Doc & { id: string }) =>
  inbox(name, { id: `${object.id}/activity`, type: "Create", object });
const update = (name: string, object: Doc & { id: string }, n: number) =>
  inbox(name, { id: `${object.id}#updates/${n}`, type: "Update", object });

// Another server's vote as Mastodon sends one: a note named after the choice, for the poll's author alone.
const ballot = (name: string, n: number | string, pollUri: string, title: string, to: string) =>
  create(name, {
    id: `${actorUri(name)}#votes/${n}`,
    type: "Note",
    name: title,
    attributedTo: actorUri(name),
    inReplyTo: pollUri,
    to: [to],
  });

async function homeStatus(who: Member, uri: string): Promise<Status> {
  const found = (await get<Status[]>("/api/v1/timelines/home?limit=40", who)).find((status) => status.uri === uri);
  expect(found, uri).toBeDefined();
  return found as Status;
}

// Moves the clock on by `ms`; afterEach brings it back.
function travel(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
}

// The Worker's scheduled handler, run through the runtime as a Cron Trigger runs it.
const cronTrigger = exports.default as unknown as { scheduled(options: { cron: string }): Promise<unknown> };
const runCron = () => cronTrigger.scheduled({ cron: "*/5 * * * *" });

type Frame = { stream?: string[]; event?: string; payload?: string };

// Every frame the socket received since the last take, once at least `count` have arrived.
async function listen(who: Member, stream: string) {
  const url = `${ORIGIN}/api/v1/streaming?access_token=${who.token}&stream=${stream}`;
  const response = await exports.default.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (ws === null) {
    throw new Error("the upgrade carries no socket");
  }
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
  });
  const take = async (count: number) => {
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(count), { timeout: 5000 });
    return frames.splice(0);
  };
  return { ws, take };
}

const adminHeaders = async () => ({
  "cf-access-jwt-assertion": await outbound.assertion(ADMIN_AUD, { common_name: SERVICE_TOKEN, sub: "" }),
});
const admin = async (path: string, method = "GET") =>
  call(path, { method, origin: null, headers: await adminHeaders() });
const addEmoji = async (parts: Parts) => multipart("/admin/emojis", parts, await adminHeaders());

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().saveInstance({
    access_team_domain: TEAM,
    access_admin_aud: ADMIN_AUD,
    service_token_client_id: SERVICE_TOKEN,
  });
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "M3b-2a Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  // Cloudflare Access' key set and the other server answer through the one global fetch.
  outbound = await installOutbound();
  const accessFetch = globalThis.fetch;
  remote = await installRemote();
  const remoteFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(new Request(input, init).url).host === TEAM ? accessFetch(input, init) : remoteFetch(input, init),
  );
  addActor(remote, "rita");
  addActor(remote, "sam");
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
  // Rita follows Alice, Ben follows Alice and Rita, and Cara and Sam follow nobody.
  await inbox("rita", { id: `${REMOTE}/activities/follow-alice`, type: "Follow", object: alice.uri });
  expect(await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, ben)).toMatchObject({ following: true });
  const ritaId = (await get<Account>("/api/v1/accounts/lookup?acct=rita@remote.example")).id;
  sent();
  await send<Relationship>(`/api/v1/accounts/${ritaId}/follow`, ben);
  const [follow] = sent();
  await inbox("rita", { id: `${REMOTE}/activities/accept-ben`, type: "Accept", object: follow?.activity });
  expect((await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${ritaId}`, ben))[0]?.following).toBe(true);
  sent();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("custom emojis", () => {
  let blobcat: CustomEmoji;

  it("takes the instance's emojis from its admin alone, each image into R2", async () => {
    expect((await call("/admin/emojis")).status).toBe(403);
    expect(await (await admin("/admin/emojis")).json()).toEqual([]);
    expect(await get<CustomEmoji[]>("/api/v1/custom_emojis")).toEqual([]);

    const added = await addEmoji({ shortcode: "blobcat", file: pngFile(), category: "Cats" });
    expect(added.status).toBe(201);
    const stored = await added.json<LocalEmoji>();
    expect(stored).toEqual({
      shortcode: "blobcat",
      storage_key: expect.stringMatching(/^[\w-]{20,64}\/full\.png$/),
      category: "Cats",
      visible_in_picker: true,
    });
    const hidden = await addEmoji({ shortcode: "Hidden_1", file: pngFile(), visible_in_picker: "false" });
    expect(await hidden.json()).toMatchObject({ shortcode: "Hidden_1", category: null, visible_in_picker: false });
    expect(await (await admin("/admin/emojis")).json<LocalEmoji[]>()).toHaveLength(2);

    expect((await addEmoji({ shortcode: "blobcat", file: pngFile() })).status).toBe(409);
    for (const shortcode of ["a", "blob-cat", "x".repeat(31), ""]) {
      expect((await addEmoji({ shortcode, file: pngFile() })).status, shortcode).toBe(422);
    }
    expect((await addEmoji({ shortcode: "nofile" })).status).toBe(422);
    const text = new File(["<svg></svg>"], "a.png", { type: "image/png" });
    expect((await addEmoji({ shortcode: "notimage", file: text })).status).toBe(422);
    const large = new File([PNG, new Uint8Array(256 * 1024)], "large.png", { type: "image/png" });
    expect((await addEmoji({ shortcode: "large", file: large })).status).toBe(422);

    const listed = await get<CustomEmoji[]>("/api/v1/custom_emojis");
    const url = `${ORIGIN}/media/${stored.storage_key}`;
    expect(listed).toEqual([
      { shortcode: "blobcat", url, static_url: url, visible_in_picker: true, category: "Cats" },
      { shortcode: "Hidden_1", url: expect.any(String), static_url: expect.any(String), visible_in_picker: false },
    ]);
    blobcat = listed[0] as CustomEmoji;
    const image = await exports.default.fetch(new Request(url));
    expect([image.status, image.headers.get("content-type")]).toEqual([200, "image/png"]);
    await image.body?.cancel();
  });

  it("shows the emojis a status, its poll and a profile name, and tags them for other servers", async () => {
    const tag = {
      id: `${ORIGIN}/ap/emojis/blobcat`,
      type: "Emoji",
      name: ":blobcat:",
      icon: { type: "Image", mediaType: "image/png", url: blobcat.url },
    };
    sent();
    const status = await ask(alice, "Which :blobcat: and :unknown: or no:blobcat:here", [":blobcat: yes", "no"]);
    expect(status.emojis).toEqual([blobcat]);
    expect(status.poll?.emojis).toEqual([blobcat]);
    const { activity, object } = sentOf("Create");
    expect(JSON.stringify(activity["@context"])).toContain('"Emoji":"toot:Emoji"');
    expect(object).toMatchObject({ type: "Question", tag: [tag] });
    expect((await publish(alice, "no emoji :here", {})).emojis).toEqual([]);
    expect((await publish(alice, "Hidden still shows :Hidden_1:", {})).emojis).toMatchObject([
      { shortcode: "Hidden_1" },
    ]);

    const emojiDocument = await call("/ap/emojis/blobcat", { headers: { accept: "application/activity+json" } });
    expect(await emojiDocument.json()).toMatchObject(tag);
    expect((await call("/ap/emojis/unknown")).status).toBe(404);

    sent();
    const profile = await send<CredentialAccount>(
      "/api/v1/accounts/update_credentials",
      alice,
      { display_name: "Alice :blobcat:", note: "plain", fields_attributes: [{ name: "Pet", value: ":Hidden_1:" }] },
      "PATCH",
    );
    expect(profile.emojis.map((emoji) => emoji.shortcode)).toEqual(["blobcat", "Hidden_1"]);
    expect(sentOf("Update").object.tag).toMatchObject([tag, { name: ":Hidden_1:" }]);
    const actor = await call(`/ap/users/${alice.username}`, { headers: { accept: "application/activity+json" } });
    const actorJson = await actor.json<Doc>();
    expect(actorJson.tag).toMatchObject([tag, { name: ":Hidden_1:" }]);
    expect(JSON.stringify(actorJson["@context"])).toContain('"Emoji":"toot:Emoji"');
    const plain = await send<CredentialAccount>(
      "/api/v1/accounts/update_credentials",
      alice,
      { display_name: "Alice", fields_attributes: [{ name: "Pet", value: "none" }] },
      "PATCH",
    );
    expect(plain.emojis).toEqual([]);
  });

  it("stores an emoji's image without the metadata it carried", async () => {
    const comment = Uint8Array.from([
      0,
      0,
      0,
      14,
      ...[..."tEXtsecret-comment"].map((char) => char.charCodeAt(0)),
      0,
      0,
      0,
      0,
    ]);
    const tagged = new File([PNG.subarray(0, 33), comment, PNG.subarray(33)], "a.png", { type: "image/png" });
    const added = await addEmoji({ shortcode: "tagged", file: tagged });
    expect(added.status).toBe(201);
    const token = (await added.json<LocalEmoji>()).storage_key.split("/")[0] ?? "";
    const object = await env.MEDIA.get(`files/${token}/full`);
    expect(new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG);
    expect((await admin("/admin/emojis/tagged", "DELETE")).status).toBe(204);
  });

  it("deletes an emoji with its image", async () => {
    const key = new URL(blobcat.url).pathname.split("/")[2] ?? "";
    expect(await env.MEDIA.head(`files/${key}/full`)).not.toBeNull();
    expect((await admin("/admin/emojis/blobcat", "DELETE")).status).toBe(204);
    expect((await admin("/admin/emojis/blobcat", "DELETE")).status).toBe(204);
    expect(await env.MEDIA.head(`files/${key}/full`)).toBeNull();
    expect((await get<CustomEmoji[]>("/api/v1/custom_emojis")).map((emoji) => emoji.shortcode)).toEqual(["Hidden_1"]);
    expect((await publish(alice, "Gone :blobcat:", {})).emojis).toEqual([]);
  });
});

describe("local polls", () => {
  it("creates a poll with a status and tells other servers of a Question", async () => {
    sent();
    const before = Date.now();
    const status = await ask(alice, "Red or green?", [" Red ", "Green", " "]);
    const poll = status.poll as Poll;
    expect(poll).toEqual({
      id: status.id,
      expires_at: expect.any(String),
      expired: false,
      multiple: false,
      votes_count: 0,
      voters_count: 0,
      options: [
        { title: "Red", votes_count: 0 },
        { title: "Green", votes_count: 0 },
      ],
      emojis: [],
      voted: true,
      own_votes: [],
    });
    const end = Date.parse(poll.expires_at ?? "");
    expect(end).toBeGreaterThanOrEqual(before + 600_000);
    expect(end).toBeLessThanOrEqual(Date.now() + 600_000);

    const { activity, object, inboxes } = sentOf("Create");
    expect(inboxes).toEqual([`${REMOTE}/inbox`]);
    expect(JSON.stringify(activity["@context"])).toContain('"votersCount":"toot:votersCount"');
    expect(object).toMatchObject({
      id: status.uri,
      type: "Question",
      content: "<p>Red or green?</p>",
      oneOf: [choice("Red", 0), choice("Green", 0)],
      endTime: poll.expires_at,
      votersCount: 0,
    });
    expect(object).not.toHaveProperty("anyOf");
    expect(object).not.toHaveProperty("closed");

    // Anyone reads the poll of a public status, a viewer with what it did; a status without a poll has none.
    const anonymous = await readPoll(status.id);
    expect(anonymous).not.toHaveProperty("voted");
    expect(anonymous).not.toHaveProperty("own_votes");
    expect(await readPoll(status.id, ben)).toMatchObject({ id: status.id, voted: false, own_votes: [] });
    expect((await get<Status>(`/api/v1/statuses/${status.id}`, ben)).poll).toMatchObject({ voted: false });
    const plain = await publish(alice, "No poll here");
    expect(plain.poll).toBeNull();
    expect(await codeOf(`/api/v1/polls/${plain.id}`, ben, undefined, "GET")).toBe(404);
    expect(await codeOf("/api/v1/polls/1", ben, undefined, "GET")).toBe(404);

    const note = await call(`/ap/users/${alice.username}/statuses/${status.id}`, {
      headers: { accept: "application/activity+json" },
    });
    expect(await note.json()).toMatchObject({ type: "Question", oneOf: [{ name: "Red" }, { name: "Green" }] });
  });

  it("takes a poll as a form sends one, with several choices to make", async () => {
    sent();
    const body = new URLSearchParams([
      ["status", "Pick any"],
      ["poll[options][]", "One"],
      ["poll[options][]", "Two"],
      ["poll[options][]", "Three"],
      ["poll[expires_in]", "300"],
      ["poll[multiple]", "true"],
      ["poll[hide_totals]", "1"],
    ]);
    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/api/v1/statuses`, { method: "POST", headers: bearer(alice), body }),
    );
    expect(response.status).toBe(200);
    const { poll } = await response.json<Status>();
    expect(poll).toMatchObject({ multiple: true, options: [{ title: "One" }, { title: "Two" }, { title: "Three" }] });
    // A poll that hides its totals tells other servers no count until it ended.
    const { object } = sentOf("Create");
    expect(object.anyOf).toEqual(
      ["One", "Two", "Three"].map((name) => ({
        ...choice(name, 0),
        replies: {
          type: "Collection",
          totalItems: null,
        },
      })),
    );
    expect(object).not.toHaveProperty("oneOf");
  });

  it("refuses a poll that breaks the limits the instance tells", async () => {
    const { configuration } = await get<{ configuration: { polls: Doc } }>("/api/v2/instance");
    expect(configuration.polls).toEqual({
      max_options: 4,
      max_characters_per_option: 50,
      min_expiration: 300,
      max_expiration: 2_629_746,
    });
    const media = await upload(alice);
    const invalid: [Doc, string][] = [
      [{ ...pollOf(["A", "B"]), media_ids: [media.id] }, "media"],
      [pollOf(["Only"]), "more than one"],
      [pollOf(["A", " ", ""]), "more than one"],
      [pollOf(["A", "B", "C", "D", "E"]), "more than 4"],
      [pollOf(["A", "x".repeat(51)]), "longer than 50"],
      [pollOf(["Same", " Same "]), "duplicate"],
      [pollOf(["A", "B"], { expires_in: 299 }), "between 300 and 2629746"],
      [pollOf(["A", "B"], { expires_in: 2_629_747 }), "between"],
      [pollOf(["A", "B"], { expires_in: 600.5 }), "between"],
      [{ poll: { options: ["A", "B"] } }, "between"],
    ];
    for (const [more, message] of invalid) {
      const [status, error] = await refused("/api/v1/statuses", alice, { status: "Refused", ...more });
      expect([status, error], message).toEqual([422, expect.stringContaining(message)]);
    }
    expect(await refused("/api/v1/statuses", alice, pollOf(["A", "B"]))).toEqual([
      422,
      expect.stringContaining("blank"),
    ]);
    const widest = await ask(alice, "At the limits", ["A", "B", "C", "x".repeat(50)], { expires_in: 2_629_746 });
    expect(widest.poll?.options).toHaveLength(4);
  });

  it("counts each account's vote once and tells the poll's audience the tally", async () => {
    const status = await ask(alice, "Tea or coffee?", ["Tea", "Coffee"]);
    sent();
    const voted = await vote(status.id, ben, 1);
    expect(voted).toMatchObject({ id: status.id, votes_count: 1, voters_count: 1, voted: true, own_votes: [1] });
    expect(countsOf(voted)).toEqual([0, 1]);
    const tally = sentOf("Update");
    expect(tally.activity.actor).toBe(alice.uri);
    expect(tally.inboxes).toEqual([`${REMOTE}/inbox`]);
    expect(tally.object).toMatchObject({
      type: "Question",
      oneOf: [choice("Tea", 0), choice("Coffee", 1)],
      votersCount: 1,
    });

    expect(await voteRefused(status.id, ben, 0)).toEqual([
      422,
      "Validation failed: You have already voted on this poll",
    ]);
    expect(await voteRefused(status.id, alice, 0)).toEqual([
      422,
      "Validation failed: You cannot vote in your own polls",
    ]);
    const invalid = "Validation failed: The chosen vote option does not exist";
    expect(await voteRefused(status.id, cara)).toEqual([422, invalid]);
    expect(await voteRefused(status.id, cara, 2)).toEqual([422, invalid]);
    expect(await voteRefused(status.id, cara, -1)).toEqual([422, invalid]);
    expect(await voteRefused(status.id, cara, 0, 1)).toEqual([422, invalid]);
    expect(await refused(`/api/v1/polls/${status.id}/votes`, cara, { choices: ["one"] })).toEqual([422, invalid]);
    expect(await codeOf("/api/v1/polls/1/votes", cara, { choices: [0] })).toBe(404);
    expect(await codeOf(`/api/v1/polls/${status.id}/votes`, undefined, { choices: [0] })).toBe(401);
    expect(sent()).toEqual([]);
    expect(countsOf(await readPoll(status.id))).toEqual([0, 1]);

    // A boost's id stands for its original, and a form's choices[] count as a JSON array's.
    const boost = await send<Status>(`/api/v1/statuses/${status.id}/reblog`, cara);
    const form = await call(`/api/v1/polls/${boost.id}/votes`, { form: { "choices[]": "0" }, headers: bearer(cara) });
    expect(await form.json()).toMatchObject({ id: status.id, votes_count: 2, voters_count: 2, own_votes: [0] });

    // A poll with several choices takes more of them later, each once.
    const many = await ask(alice, "Which days?", ["Mon", "Tue", "Wed"], { multiple: true });
    expect(await vote(many.id, ben, 0, 2)).toMatchObject({ votes_count: 2, voters_count: 1, own_votes: [0, 2] });
    expect(await vote(many.id, ben, 1)).toMatchObject({ votes_count: 3, voters_count: 1, own_votes: [0, 2, 1] });
    expect((await voteRefused(many.id, ben, 1, 0))[0]).toBe(422);
    expect((await voteRefused(many.id, ben, 1, 1))[0]).toBe(422);
    expect(countsOf(await readPoll(many.id))).toEqual([1, 1, 1]);

    // A poll is its status's audience's alone.
    const followers = await ask(alice, "Followers only", ["A", "B"], {}, { visibility: "private" });
    expect(await codeOf(`/api/v1/polls/${followers.id}`, cara, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/polls/${followers.id}`, undefined, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/polls/${followers.id}/votes`, cara, { choices: [0] })).toBe(404);
    expect(await vote(followers.id, ben, 0)).toMatchObject({ votes_count: 1 });
  });

  it("hides each choice's count from all but the author until the poll ends", async () => {
    const status = await ask(alice, "Secret ballot", ["Yes", "No"], { hide_totals: true, expires_in: 300 });
    const voted = await vote(status.id, ben, 0);
    expect(voted).toMatchObject({ votes_count: 1, voters_count: 1, own_votes: [0] });
    expect(countsOf(voted)).toEqual([null, null]);
    expect(countsOf(await readPoll(status.id))).toEqual([null, null]);
    expect(countsOf((await get<Status>(`/api/v1/statuses/${status.id}`, cara)).poll)).toEqual([null, null]);
    expect(countsOf(await readPoll(status.id, alice))).toEqual([1, 0]);
    const hidden = await (await call(`/@${alice.username}/${status.id}`)).text();
    expect(hidden).toContain("Results appear when the poll ends.");

    travel(5 * MINUTE + 1000);
    const ended = await readPoll(status.id, cara);
    expect(ended).toMatchObject({ expired: true, voted: false });
    expect(countsOf(ended)).toEqual([1, 0]);
    expect(await voteRefused(status.id, cara, 0)).toEqual([422, "Validation failed: The poll has already ended"]);
    const note = await call(`/ap/users/${alice.username}/statuses/${status.id}`, {
      headers: { accept: "application/activity+json" },
    });
    expect(await note.json()).toMatchObject({ oneOf: [choice("Yes", 1), choice("No", 0)], closed: ended.expires_at });
  });

  it("starts the count again when an edit changes the choices, and keeps each version's", async () => {
    const status = await ask(alice, "First wording", ["A", "B"]);
    await vote(status.id, ben, 0);
    const edit = (json: Doc) => send<Status>(`/api/v1/statuses/${status.id}`, alice, json, "PUT");

    // The same choices keep their votes, and the poll runs anew from the edit.
    const reworded = await edit({ status: "Second wording", ...pollOf(["A", "B"], { expires_in: 3600 }) });
    expect(reworded.poll).toMatchObject({ votes_count: 1, voters_count: 1 });
    expect(countsOf(reworded.poll)).toEqual([1, 0]);
    expect(Date.parse(reworded.poll?.expires_at ?? "")).toBeGreaterThan(Date.parse(status.poll?.expires_at ?? ""));
    expect((await readPoll(status.id, ben)).own_votes).toEqual([0]);

    sent();
    const changed = await edit({ status: "Second wording", ...pollOf(["A", "B", "C"]) });
    expect(changed.poll).toMatchObject({ votes_count: 0, voters_count: 0 });
    expect(await readPoll(status.id, ben)).toMatchObject({ voted: false, own_votes: [] });
    expect(sentOf("Update").object).toMatchObject({
      type: "Question",
      oneOf: [{ name: "A" }, { name: "B" }, { name: "C" }],
    });
    await vote(status.id, ben, 2);
    const several = await edit({ status: "Second wording", ...pollOf(["A", "B", "C"], { multiple: true }) });
    expect(several.poll).toMatchObject({ multiple: true, votes_count: 0 });

    expect(await refused(`/api/v1/statuses/${status.id}`, alice, { status: "x", ...pollOf(["A"]) }, "PUT")).toEqual([
      422,
      expect.stringContaining("more than one"),
    ]);
    const media = await upload(alice);
    const both = { status: "x", ...pollOf(["A", "B"]), media_ids: [media.id] };
    expect((await refused(`/api/v1/statuses/${status.id}`, alice, both, "PUT"))[0]).toBe(422);

    // An edit that asks for no poll takes it off the status.
    const bare = await edit({ status: "No poll any more" });
    expect(bare.poll).toBeNull();
    expect(await codeOf(`/api/v1/polls/${status.id}`, ben, undefined, "GET")).toBe(404);

    const history = await get<StatusEdit[]>(`/api/v1/statuses/${status.id}/history`, ben);
    const titles = (version: StatusEdit) => version.poll?.options.map((option) => option.title) ?? null;
    expect(history.map(titles)).toEqual([["A", "B"], ["A", "B"], ["A", "B", "C"], ["A", "B", "C"], null]);
  });

  it("counts another server's vote without making a status of it", async () => {
    const status = await ask(alice, "Cats or dogs?", ["Cats", "Dogs"]);
    sent();
    await ballot("rita", "cats-1", status.uri, "Cats", alice.uri);
    const counted = await readPoll(status.id, alice);
    expect(counted).toMatchObject({ votes_count: 1, voters_count: 1 });
    expect(countsOf(counted)).toEqual([1, 0]);
    const tally = sentOf("Update");
    expect(tally.inboxes).toEqual([`${REMOTE}/inbox`]);
    expect(tally.activity.id).toMatch(new RegExp(`^${status.uri}#updates/\\d+$`));
    expect(tally.object).toMatchObject({
      id: status.uri,
      oneOf: [choice("Cats", 1), choice("Dogs", 0)],
      votersCount: 1,
    });
    expect((await get<Status>(`/api/v1/statuses/${status.id}`, alice)).replies_count).toBe(0);
    const context = await get<{ descendants: Status[] }>(`/api/v1/statuses/${status.id}/context`, alice);
    expect(context.descendants).toEqual([]);

    // A redelivery, a second vote in a single-choice poll and a name that is no choice count nothing.
    await ballot("rita", "cats-1", status.uri, "Cats", alice.uri);
    await ballot("rita", "dogs-1", status.uri, "Dogs", alice.uri);
    await ballot("sam", "birds-1", status.uri, "Birds", alice.uri);
    expect(countsOf(await readPoll(status.id, alice))).toEqual([1, 0]);
    expect(sent()).toEqual([]);
    await ballot("sam", "dogs-1", status.uri, "Dogs", alice.uri);
    expect(countsOf(await readPoll(status.id, alice))).toEqual([1, 1]);
    expect(sentOf("Update").object).toMatchObject({ votersCount: 2 });

    // Each choice of a poll with several is a vote of its own; an actor that may not read the poll has none.
    const many = await ask(alice, "Any of these?", ["One", "Two"], { multiple: true });
    await ballot("rita", "one", many.uri, "One", alice.uri);
    await ballot("rita", "two", many.uri, "Two", alice.uri);
    await ballot("rita", "two-again", many.uri, "Two", alice.uri);
    expect(await readPoll(many.id, alice)).toMatchObject({ votes_count: 2, voters_count: 1 });
    const followers = await ask(alice, "Followers decide", ["Yes", "No"], {}, { visibility: "private" });
    await ballot("sam", "private-yes", followers.uri, "Yes", alice.uri);
    await ballot("rita", "private-no", followers.uri, "No", alice.uri);
    expect(countsOf(await readPoll(followers.id, alice))).toEqual([0, 1]);
  });

  it("tells a poll's author and its voters here of its end, once", async () => {
    const status = await ask(alice, "Ends soon", ["Now", "Later"], { expires_in: 300 });
    await vote(status.id, ben, 0);
    await ballot("rita", "ends-soon", status.uri, "Later", alice.uri);
    await runCron();
    expect(await endsTold(alice, status)).toEqual([]);

    travel(5 * MINUTE + 1000);
    const author = await listen(alice, "user:notification");
    await runCron();
    const [frame] = await author.take(1);
    expect(frame).toMatchObject({ stream: ["user:notification"], event: "notification" });
    author.ws.close();
    for (const told of [alice, ben]) {
      const [notification, ...rest] = await endsTold(told, status);
      expect(rest).toEqual([]);
      expect(notification).toMatchObject({ type: "poll", account: { id: alice.id }, status: { id: status.id } });
      expect(notification?.status?.poll).toMatchObject({ expired: true, votes_count: 2 });
    }
    expect(await endsTold(cara, status)).toEqual([]);

    // A later run tells nothing again, also of a notification that was dismissed.
    await send("/api/v1/notifications/clear", ben);
    await runCron();
    expect(await endsTold(alice, status)).toHaveLength(1);
    expect(await endsTold(ben, status)).toEqual([]);
  });

  it("shows a poll on its status's page and applies filters to its choices", async () => {
    const status = await ask(alice, "On the page", ["Pineapple", "Anchovies"]);
    await vote(status.id, ben, 0);
    const html = await (await call(`/@${alice.username}/${status.id}`)).text();
    expect(html).toContain('class="poll"');
    expect(html).toContain("Pineapple");
    expect(html).toContain("Anchovies");
    expect(await (await call(`/@${alice.username}`)).text()).toContain("Pineapple");

    const filter = await send<{ id: string }>("/api/v2/filters", cara, {
      title: "Toppings",
      context: ["home", "public"],
      keywords_attributes: [{ keyword: "anchovies", whole_word: true }],
    });
    const read = await get<Status>(`/api/v1/statuses/${status.id}`, cara);
    expect(read.filtered).toMatchObject([{ filter: { title: "Toppings" }, keyword_matches: ["anchovies"] }]);
    await send(`/api/v2/filters/${filter.id}`, cara, {}, "DELETE");
  });
});

describe("another server's polls", () => {
  it("reads a Question's choices, tallies and end, and votes in it with a note for each choice", async () => {
    const endTime = new Date(Date.now() + 60 * MINUTE).toISOString();
    const first = question("rita", 1, { oneOf: [choice("Yes", 3), choice("No", 1)], endTime, votersCount: 4 });
    await create("rita", first);
    const status = await homeStatus(ben, first.id);
    expect(status.poll).toEqual({
      id: status.id,
      expires_at: endTime,
      expired: false,
      multiple: false,
      votes_count: 4,
      voters_count: 4,
      options: [
        { title: "Yes", votes_count: 3 },
        { title: "No", votes_count: 1 },
      ],
      emojis: [],
      voted: false,
      own_votes: [],
    });

    sent();
    const voted = await vote(status.id, ben, 1);
    expect(voted).toMatchObject({ votes_count: 5, voters_count: 5, voted: true, own_votes: [1] });
    const { activity, object, inboxes } = sentOf("Create");
    expect(inboxes).toEqual([`${actorUri("rita")}/inbox`]);
    expect(activity).toMatchObject({ actor: ben.uri, to: [actorUri("rita")] });
    expect(object).toEqual({
      id: `${ben.uri}#votes/${status.id}/1`,
      type: "Note",
      name: "No",
      attributedTo: ben.uri,
      inReplyTo: first.id,
      to: [actorUri("rita")],
    });
    expect((await voteRefused(status.id, ben, 0))[0]).toBe(422);

    // The tallies its server tells replace the ones counted here, and the vote cast here stays.
    await update("rita", { ...first, oneOf: [choice("Yes", 7), choice("No", 5)], votersCount: 12 }, 1);
    const retallied = await readPoll(status.id, ben);
    expect(retallied).toMatchObject({ votes_count: 12, voters_count: 12, voted: true, own_votes: [1] });
    expect(countsOf(retallied)).toEqual([7, 5]);
    expect((await get<Status>(`/api/v1/statuses/${status.id}`, ben)).edited_at).toBeNull();
    // Sam's word of Rita's poll changes nothing.
    await update("sam", { ...first, oneOf: [choice("Yes", 0), choice("No", 0)] }, 2);
    expect(countsOf(await readPoll(status.id, ben))).toEqual([7, 5]);

    // An edit that changes the choices starts the count again; one that closes the poll ends it.
    const updated = "2026-12-12T00:00:00Z";
    const edited = { ...first, updated, oneOf: [choice("Yes", 0), choice("Maybe", 0)], votersCount: 0 };
    await update("rita", edited, 3);
    expect(await readPoll(status.id, ben)).toMatchObject({ votes_count: 0, voted: false, own_votes: [] });
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${status.id}/history`, ben);
    expect(history.map((version) => version.poll?.options.map((option) => option.title))).toEqual([
      ["Yes", "No"],
      ["Yes", "Maybe"],
    ]);
    await vote(status.id, ben, 0);
    const closed = "2026-12-13T00:00:00Z";
    await update("rita", { ...edited, oneOf: [choice("Yes", 2), choice("Maybe", 1)], closed }, 4);
    const ended = await readPoll(status.id, ben);
    expect(ended).toMatchObject({ expired: true, expires_at: "2026-12-13T00:00:00.000Z", own_votes: [0] });
    expect(countsOf(ended)).toEqual([2, 1]);
    expect(await voteRefused(status.id, cara, 1)).toEqual([422, "Validation failed: The poll has already ended"]);
  });

  it("reads a Question with several choices to make, and one without an end", async () => {
    const many = question("rita", 2, { anyOf: [choice("A", 2), choice("B", 0), choice("C", 1)] });
    await create("rita", many);
    const status = await homeStatus(ben, many.id);
    expect(status.poll).toMatchObject({
      multiple: true,
      expires_at: null,
      expired: false,
      votes_count: 3,
      voters_count: null,
    });
    sent();
    expect(await vote(status.id, ben, 0, 2)).toMatchObject({ votes_count: 5, voters_count: null, own_votes: [0, 2] });
    const votes = sent().map((message) => message.activity.object as Doc);
    expect(votes.map((note) => [note.id, note.name])).toEqual([
      [`${ben.uri}#votes/${status.id}/0`, "A"],
      [`${ben.uri}#votes/${status.id}/2`, "C"],
    ]);
    // A Question without choices is a note.
    const none = question("rita", 3);
    await create("rita", none);
    expect((await homeStatus(ben, none.id)).poll).toBeNull();
  });
});

describe("scheduled statuses", () => {
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
  const schedule = (who: Member, status: string, at: string, more: Doc = {}, headers: Record<string, string> = {}) =>
    call("/api/v1/statuses", { json: { status, scheduled_at: at, ...more }, headers: { ...bearer(who), ...headers } });
  const listOf = (who: Member) => get<Scheduled[]>("/api/v1/scheduled_statuses", who);

  it("keeps a status for later instead of publishing it, with the uploads it names", async () => {
    sent();
    const media = await upload(alice);
    const at = inMinutes(10);
    const response = await schedule(alice, "Later, with media", at, {
      media_ids: [media.id],
      spoiler_text: "cw",
      visibility: "unlisted",
      language: "en",
    });
    expect(response.status).toBe(200);
    const scheduled = await response.json<Scheduled>();
    expect(scheduled).toEqual({
      id: expect.stringMatching(/^\d+$/),
      scheduled_at: at,
      params: {
        text: "Later, with media",
        spoiler_text: "cw",
        sensitive: true,
        visibility: "unlisted",
        language: "en",
        in_reply_to_id: null,
        quoted_status_id: null,
        quote_approval_policy: null,
        media_ids: [media.id],
        poll: null,
        idempotency: null,
      },
      media_attachments: [media],
    });
    expect(sent()).toEqual([]);
    const statuses = await get<Status[]>(`/api/v1/accounts/${alice.id}/statuses`, alice);
    expect(statuses.map((status) => status.content)).not.toContain("<p>Later, with media</p>");

    // The upload is the scheduled status's alone until it is published or deleted.
    const taken = "Validation failed: Media not found or already attached to another status";
    expect(await refused("/api/v1/statuses", alice, { status: "Now", media_ids: [media.id] })).toEqual([422, taken]);
    const again = await schedule(alice, "Also later", inMinutes(20), { media_ids: [media.id] });
    expect([again.status, (await again.json<{ error: string }>()).error]).toEqual([422, taken]);
    const foreign = await upload(ben);
    expect((await schedule(alice, "Not mine", inMinutes(20), { media_ids: [foreign.id] })).status).toBe(422);

    expect(await send<Doc>(`/api/v1/scheduled_statuses/${scheduled.id}`, alice, {}, "DELETE")).toEqual({});
    expect(await codeOf(`/api/v1/scheduled_statuses/${scheduled.id}`, alice, undefined, "DELETE")).toBe(404);
    const freed = await publish(alice, "Now", { media_ids: [media.id] });
    expect(freed.media_attachments).toMatchObject([{ id: media.id }]);
  });

  it("schedules no sooner than five minutes from now, and validates the status as any other", async () => {
    const tooSoon = "Validation failed: Scheduled at must be at least 5 minutes in the future";
    for (const at of [inMinutes(4), inMinutes(-60), "tomorrow", "", "2026"]) {
      const response = await schedule(alice, "Too soon", at);
      expect([response.status, (await response.json<{ error: string }>()).error], at).toEqual([422, tooSoon]);
    }
    expect((await schedule(alice, " ", inMinutes(10))).status).toBe(422);
    expect((await schedule(alice, "Bad poll", inMinutes(10), pollOf(["Only"]))).status).toBe(422);
    expect((await schedule(alice, "Bad visibility", inMinutes(10), { visibility: "secret" })).status).toBe(422);
    expect((await schedule(alice, "No parent", inMinutes(10), { in_reply_to_id: "1" })).status).toBe(404);
    expect(await listOf(alice)).toEqual([]);

    // A repeated Idempotency-Key answers with the scheduled status its first use made.
    const key = { "idempotency-key": "m3b2a-scheduled" };
    const first = await (await schedule(alice, "Once", inMinutes(6), {}, key)).json<Scheduled>();
    const second = await (await schedule(alice, "Once", inMinutes(6), {}, key)).json<Scheduled>();
    expect(second).toEqual(first);
    expect(first.params.idempotency).toBe("m3b2a-scheduled");
    expect(await listOf(alice)).toEqual([first]);
    await send(`/api/v1/scheduled_statuses/${first.id}`, alice, {}, "DELETE");
  });

  it("lists, reads and reschedules the scheduled statuses of their author alone", async () => {
    const parent = await publish(ben, "A status to answer");
    const answers = { in_reply_to_id: parent.id, ...pollOf(["Up", "Down"], { multiple: true }) };
    const first = await (await schedule(alice, "First", inMinutes(30), answers)).json<Scheduled>();
    const second = await (await schedule(alice, "Second", inMinutes(20))).json<Scheduled>();
    expect(first.params).toMatchObject({
      in_reply_to_id: parent.id,
      poll: { options: ["Up", "Down"], expires_in: 600, multiple: true, hide_totals: false },
    });
    expect(await listOf(alice)).toEqual([second, first]);
    expect(await get<Scheduled>(`/api/v1/scheduled_statuses/${first.id}`, alice)).toEqual(first);

    const page = await call("/api/v1/scheduled_statuses?limit=1", { headers: bearer(alice) });
    expect(await page.json()).toEqual([second]);
    const next = /<([^>]+)>; rel="next"/.exec(page.headers.get("link") ?? "")?.[1] ?? "";
    expect(next).toContain(`max_id=${second.id}`);
    expect(await get<Scheduled[]>(next.replace(ORIGIN, ""), alice)).toEqual([first]);
    expect(await get<Scheduled[]>(`/api/v1/scheduled_statuses?min_id=${first.id}`, alice)).toEqual([second]);

    const at = inMinutes(40);
    const moved = await send<Scheduled>(`/api/v1/scheduled_statuses/${first.id}`, alice, { scheduled_at: at }, "PUT");
    expect(moved).toEqual({ ...first, scheduled_at: at });
    expect(await get<Scheduled>(`/api/v1/scheduled_statuses/${first.id}`, alice)).toEqual(moved);
    const sooner = { scheduled_at: inMinutes(3) };
    expect(await codeOf(`/api/v1/scheduled_statuses/${first.id}`, alice, sooner, "PUT")).toBe(422);
    expect(await codeOf(`/api/v1/scheduled_statuses/${first.id}`, alice, {}, "PUT")).toBe(422);

    // Somebody else's scheduled status answers as a missing one.
    expect(await listOf(ben)).toEqual([]);
    expect(await codeOf(`/api/v1/scheduled_statuses/${first.id}`, ben, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/scheduled_statuses/${first.id}`, ben, { scheduled_at: at }, "PUT")).toBe(404);
    expect(await codeOf(`/api/v1/scheduled_statuses/${first.id}`, ben, undefined, "DELETE")).toBe(404);
    expect(await codeOf("/api/v1/scheduled_statuses", undefined, undefined, "GET")).toBe(401);
    for (const scheduled of [first, second]) {
      await send(`/api/v1/scheduled_statuses/${scheduled.id}`, alice, {}, "DELETE");
    }
  });

  it("publishes each status that is due on the Cron, and tells other servers and the streams of it", async () => {
    const media = await upload(alice);
    const due = await (await schedule(alice, "Due first", inMinutes(6), { media_ids: [media.id] })).json<Scheduled>();
    const polled = await (await schedule(alice, "Due second", inMinutes(8), pollOf(["Up", "Down"]))).json<Scheduled>();
    const later = await (await schedule(alice, "Not yet", inMinutes(60))).json<Scheduled>();
    await runCron();
    expect(await listOf(alice)).toHaveLength(3);

    travel(10 * MINUTE);
    const now = Date.now();
    sent();
    const follower = await listen(ben, "user");
    await runCron();
    expect(await listOf(alice)).toEqual([later]);
    expect((await store().instance()).config.last_cron_at).toBe(now);

    const [second, first] = await get<Status[]>(`/api/v1/accounts/${alice.id}/statuses?limit=2`, alice);
    expect(first).toMatchObject({
      content: "<p>Due first</p>",
      created_at: new Date(now).toISOString(),
      media_attachments: [{ id: media.id }],
      poll: null,
    });
    expect(second).toMatchObject({ content: "<p>Due second</p>", poll: { votes_count: 0, expired: false } });
    expect(second?.poll?.expires_at).toBe(new Date(now + 600_000).toISOString());
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${first?.id}/history`, alice);
    expect(history).toMatchObject([{ created_at: first?.created_at, media_attachments: [{ id: media.id }] }]);

    const creates = sent();
    expect(creates.map((message) => [message.activity.type, message.inboxUrl])).toEqual([
      ["Create", `${REMOTE}/inbox`],
      ["Create", `${REMOTE}/inbox`],
    ]);
    expect(creates.map((message) => (message.activity.object as Doc).type)).toEqual(["Note", "Question"]);
    // The same run tells Ben of the polls he voted in that ended meanwhile.
    const frames = (await follower.take(2)).filter((frame) => frame.event === "update");
    expect(frames.map((frame) => frame.stream)).toEqual([["user"], ["user"]]);
    expect(frames.map((frame) => (JSON.parse(frame.payload ?? "{}") as Status).id)).toEqual([first?.id, second?.id]);
    follower.ws.close();

    // The published status keeps its upload, and what was published is published once.
    expect((await refused("/api/v1/statuses", alice, { status: "Again", media_ids: [media.id] }))[0]).toBe(422);
    await runCron();
    expect(sent()).toEqual([]);
    expect([due.id, polled.id]).not.toContain(later.id);
    await send(`/api/v1/scheduled_statuses/${later.id}`, alice, {}, "DELETE");
  });

  it("drops a scheduled status whose parent is gone by the time it is due", async () => {
    const parent = await publish(ben, "Soon deleted");
    const reply = await schedule(alice, "An answer to nothing", inMinutes(6), { in_reply_to_id: parent.id });
    expect(reply.status).toBe(200);
    await send(`/api/v1/statuses/${parent.id}`, ben, {}, "DELETE");
    travel(10 * MINUTE);
    sent();
    await runCron();
    expect(await listOf(alice)).toEqual([]);
    expect(sent()).toEqual([]);
  });
});

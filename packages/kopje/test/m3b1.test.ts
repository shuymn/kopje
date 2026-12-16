import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Account, FeaturedTag, FilterResult, Notification, Relationship, Status } from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./m2a-support";
import { call, ORIGIN, OWNER_EMAIL } from "./support";

// M3b-1 end to end on the one CoreStore an install has: a local account's lists, the hashtags it follows and
// features, its filters, markers and preferences, and what each of them does to its timelines and streams.

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "m3b1-client";
const AS = "https://www.w3.org/ns/activitystreams";

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; uri: string; token: string };
type List = { id: string; title: string; replies_policy: string; exclusive: boolean };
type Tag = { name: string; url: string; history: unknown[]; following?: boolean };
type Keyword = { id: string; keyword: string; whole_word: boolean };
type Filter = {
  id: string;
  title: string;
  context: string[];
  expires_at: string | null;
  filter_action: string;
  keywords: Keyword[];
  statuses: { id: string; status_id: string }[];
};
type LegacyFilter = { id: string; phrase: string; context: string[]; whole_word: boolean; irreversible: boolean };
type Marker = { last_read_id: string; version: number; updated_at: string };

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;
let dan: Member;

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
  const username = `m3b1_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
  await store().signIn(email, session, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  return { id, username, uri: `${ORIGIN}/ap/users/${username}`, token: await tokenFor(id, "read write follow") };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function get<T>(path: string, who?: Member): Promise<T> {
  const response = await call(path, who === undefined ? {} : { headers: bearer(who.token) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who.token) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

const codeOf = async (path: string, who: Member, json?: unknown, method = "POST") =>
  (await call(path, { ...(json === undefined ? {} : { json }), method, headers: bearer(who.token) })).status;

const publish = (who: Member, status: string, visibility = "public", more: Doc = {}) =>
  send<Status>("/api/v1/statuses", who, { status, visibility, ...more });
const replyTo = (who: Member, parent: { id: string }, status: string) =>
  publish(who, status, "public", { in_reply_to_id: parent.id });
const idsOf = async (path: string, who?: Member) => (await get<{ id: string }[]>(path, who)).map((item) => item.id);
const onAccount = (target: { id: string }, action: string, who: Member) =>
  send<Relationship>(`/api/v1/accounts/${target.id}/${action}`, who);
const homeOf = (who: Member) => get<Status[]>("/api/v1/timelines/home?limit=40", who);
const inHome = async (who: Member, status: { id: string }) =>
  (await homeOf(who)).find((listed) => listed.id === status.id);

// The page a list's Link header names as the next one.
function nextPage(response: Response): string {
  const next = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1] ?? "";
  expect(next).toContain("max_id=");
  return next.replace(ORIGIN, "");
}

type Frame = { stream?: string[]; event?: string; payload?: string };
type Socket = { ws: WebSocket; take: (count: number) => Promise<Frame[]> };

// Every frame the socket received since the last take, once at least `count` have arrived.
async function listen(who: Member, stream: string): Promise<Socket> {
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

const shown = (frames: Frame[]) => frames.map((frame) => [frame.stream?.join(" "), frame.event]);
const statusIn = (frame: Frame | undefined) => JSON.parse(frame?.payload ?? "{}") as Status;

const newList = (who: Member, title: string, more: Doc = {}) => send<List>("/api/v1/lists", who, { title, ...more });
const addTo = (list: List, who: Member, ...members: Member[]) =>
  send<Doc>(`/api/v1/lists/${list.id}/accounts`, who, { account_ids: members.map((listed) => listed.id) });
const membersOf = (list: List, who: Member) => idsOf(`/api/v1/lists/${list.id}/accounts`, who);
const listTimeline = (list: List, who: Member) => idsOf(`/api/v1/timelines/list/${list.id}`, who);

const newFilter = (who: Member, title: string, context: string[], more: Doc = {}) =>
  send<Filter>("/api/v2/filters", who, { title, context, ...more });
const dropFilter = (filter: { id: string }, who: Member) =>
  send<Doc>(`/api/v2/filters/${filter.id}`, who, {}, "DELETE");
const word = (keyword: string, whole_word = false) => ({ keyword, whole_word });
const titlesOf = (status: Status | undefined) => (status?.filtered ?? []).map((result) => result.filter.title);

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "M3b-1 Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  remote = await installRemote();
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
  dan = await member("dan");
  for (const followed of [ben, cara]) {
    expect((await onAccount(followed, "follow", alice)).following).toBe(true);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("lists", () => {
  it("creates, reads, changes and deletes the lists of their owner alone", async () => {
    const list = await newList(alice, "  Friends ");
    expect(list).toEqual({ id: list.id, title: "Friends", replies_policy: "list", exclusive: false });
    const other = await newList(alice, "Quiet", { replies_policy: "none", exclusive: true });
    expect(other).toMatchObject({ replies_policy: "none", exclusive: true });
    expect(await get<List[]>("/api/v1/lists", alice)).toEqual([list, other]);
    expect(await get<List>(`/api/v1/lists/${list.id}`, alice)).toEqual(list);

    expect(await codeOf("/api/v1/lists", alice, { title: " " })).toBe(422);
    expect(await codeOf("/api/v1/lists", alice, {})).toBe(422);
    expect(await codeOf("/api/v1/lists", alice, { title: "Bad", replies_policy: "everyone" })).toBe(422);

    const changed = await send<List>(`/api/v1/lists/${list.id}`, alice, { replies_policy: "followed" }, "PUT");
    expect(changed).toEqual({ ...list, replies_policy: "followed" });
    expect(
      await send<List>(`/api/v1/lists/${list.id}`, alice, { title: "Close friends", exclusive: "true" }, "PUT"),
    ).toEqual({
      id: list.id,
      title: "Close friends",
      replies_policy: "followed",
      exclusive: true,
    });

    // Somebody else's list answers as a missing one.
    expect(await get<List[]>("/api/v1/lists", ben)).toEqual([]);
    expect(await codeOf(`/api/v1/lists/${list.id}`, ben, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/lists/${list.id}`, ben, { title: "Mine now" }, "PUT")).toBe(404);
    expect(await codeOf(`/api/v1/lists/${list.id}`, ben, undefined, "DELETE")).toBe(404);
    expect(await codeOf(`/api/v1/timelines/list/${list.id}`, ben, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/lists/${list.id}/accounts`, ben, undefined, "GET")).toBe(404);

    for (const gone of [list, other]) {
      expect(await send<Doc>(`/api/v1/lists/${gone.id}`, alice, {}, "DELETE")).toEqual({});
    }
    expect(await get<List[]>("/api/v1/lists", alice)).toEqual([]);
    expect(await codeOf(`/api/v1/lists/${list.id}`, alice, undefined, "GET")).toBe(404);
  });

  it("asks for the list scopes", async () => {
    const reader = bearer(await tokenFor(alice.id, "read:lists"));
    const writer = bearer(await tokenFor(alice.id, "write:lists"));
    expect((await call("/api/v1/lists")).status).toBe(401);
    expect((await call("/api/v1/lists", { headers: writer })).status).toBe(403);
    expect((await call("/api/v1/lists", { headers: reader })).status).toBe(200);
    expect((await call("/api/v1/lists", { headers: reader, json: { title: "No" } })).status).toBe(403);
    const made = await call("/api/v1/lists", { headers: writer, json: { title: "Scoped" } });
    expect(made.status).toBe(200);
    const { id } = await made.json<List>();
    // The list's timeline takes either reading scope.
    expect((await call(`/api/v1/timelines/list/${id}`, { headers: reader })).status).toBe(200);
    expect((await call(`/api/v1/timelines/list/${id}`, { headers: writer })).status).toBe(403);
    const statuses = bearer(await tokenFor(alice.id, "read:statuses"));
    expect((await call(`/api/v1/timelines/list/${id}`, { headers: statuses })).status).toBe(200);
    expect((await call(`/api/v1/lists/${id}`, { method: "DELETE", headers: writer })).status).toBe(200);
  });

  it("takes only accounts its owner follows, and lets them go with the follow", async () => {
    const owner = await member("lister");
    const [one, two, three] = [await member("one"), await member("two"), await member("three")];
    const list = await newList(owner, "Members");
    // Nobody is on a list of an account that does not follow them.
    expect(await codeOf(`/api/v1/lists/${list.id}/accounts`, owner, { account_ids: [one.id] })).toBe(422);
    for (const followed of [one, two, three]) {
      await onAccount(followed, "follow", owner);
    }
    expect(await codeOf(`/api/v1/lists/${list.id}/accounts`, owner, { account_ids: [one.id, dan.id] })).toBe(422);
    expect(await membersOf(list, owner)).toEqual([]);
    expect(await addTo(list, owner, one, two)).toEqual({});
    // Adding a member again changes nothing.
    await addTo(list, owner, two, three);
    expect(await membersOf(list, owner)).toEqual([three.id, two.id, one.id]);

    const page = await call(`/api/v1/lists/${list.id}/accounts?limit=2`, { headers: bearer(owner.token) });
    expect((await page.json<Account[]>()).map((account) => account.id)).toEqual([three.id, two.id]);
    expect(await idsOf(nextPage(page), owner)).toEqual([one.id]);
    // Mastodon's clients ask for every member with limit=0.
    expect(await idsOf(`/api/v1/lists/${list.id}/accounts?limit=0`, owner)).toEqual([three.id, two.id, one.id]);

    const second = await newList(owner, "Second");
    await addTo(second, owner, two);
    expect(await idsOf(`/api/v1/accounts/${two.id}/lists`, owner)).toEqual([list.id, second.id]);
    expect(await idsOf(`/api/v1/accounts/${one.id}/lists`, owner)).toEqual([list.id]);
    expect(await idsOf(`/api/v1/accounts/${dan.id}/lists`, owner)).toEqual([]);

    // Removed by the body, and by the query as some clients send a DELETE.
    await send(`/api/v1/lists/${second.id}/accounts`, owner, { account_ids: [two.id] }, "DELETE");
    expect(await membersOf(second, owner)).toEqual([]);
    await addTo(second, owner, two);
    const byQuery = `/api/v1/lists/${second.id}/accounts?account_ids[]=${two.id}`;
    expect((await call(byQuery, { method: "DELETE", headers: bearer(owner.token) })).status).toBe(200);
    expect(await membersOf(second, owner)).toEqual([]);

    // An unfollow and a block each take the account off every list of the owner's.
    await addTo(second, owner, one);
    await onAccount(one, "unfollow", owner);
    expect(await membersOf(list, owner)).toEqual([three.id, two.id]);
    expect(await membersOf(second, owner)).toEqual([]);
    await onAccount(two, "block", owner);
    expect(await membersOf(list, owner)).toEqual([three.id]);
    // So does the member's own block of the owner, which ends the follow as well.
    await onAccount(owner, "block", three);
    expect(await membersOf(list, owner)).toEqual([]);
  });

  it("lists its members' statuses, and the replies its policy shows", async () => {
    const owner = await member("reader");
    const [poster, peer, friend] = [await member("poster"), await member("peer"), await member("friend")];
    for (const followed of [poster, peer, friend]) {
      await onAccount(followed, "follow", owner);
    }
    const list = await newList(owner, "Policy");
    await addTo(list, owner, poster, peer);
    const mine = await publish(owner, "The owner's own");
    const [toPeer, toFriend, toStranger] = [
      await publish(peer, "A member's"),
      await publish(friend, "A followed account's"),
      await publish(dan, "A stranger's"),
    ];
    const plain = await publish(poster, "A plain status");
    const replies = {
      member: await replyTo(poster, toPeer, "To a member"),
      followed: await replyTo(poster, toFriend, "To a followed account"),
      stranger: await replyTo(poster, toStranger, "To a stranger"),
      self: await replyTo(poster, plain, "To myself"),
      owner: await replyTo(poster, mine, "To the list's owner"),
    };
    await publish(poster, `@${owner.username} for your eyes only`, "direct");
    const boost = await send<Status>(`/api/v1/statuses/${toStranger.id}/reblog`, poster);

    const always = [boost.id, replies.owner.id, replies.self.id];
    // The list's own statuses: no status of an account that is not on it, the owner's included.
    expect(await listTimeline(list, owner)).toEqual([...always, replies.member.id, plain.id, toPeer.id]);
    await send(`/api/v1/lists/${list.id}`, owner, { replies_policy: "followed" }, "PUT");
    expect(await listTimeline(list, owner)).toEqual([
      ...always,
      replies.followed.id,
      replies.member.id,
      plain.id,
      toPeer.id,
    ]);
    await send(`/api/v1/lists/${list.id}`, owner, { replies_policy: "none" }, "PUT");
    expect(await listTimeline(list, owner)).toEqual([...always, plain.id, toPeer.id]);

    const page = await call(`/api/v1/timelines/list/${list.id}?limit=2`, { headers: bearer(owner.token) });
    expect((await page.json<Status[]>()).map((status) => status.id)).toEqual([boost.id, replies.owner.id]);
    expect((await idsOf(nextPage(page), owner))[0]).toBe(replies.self.id);
    // A muted member's statuses leave the list's timeline as they leave the home timeline.
    await onAccount(peer, "mute", owner);
    expect(await listTimeline(list, owner)).toEqual([...always, plain.id]);
  });

  it("keeps the members of an exclusive list out of the home timeline and its stream", async () => {
    const owner = await member("exclusive");
    const quiet = await member("quiet");
    await onAccount(quiet, "follow", owner);
    const list = await newList(owner, "Apart", { exclusive: true });
    const before = await publish(quiet, "Before the list");
    expect(await inHome(owner, before)).toBeDefined();

    await addTo(list, owner, quiet);
    const own = await publish(owner, "The owner's own stays");
    expect((await homeOf(owner)).map((status) => status.id)).toEqual([own.id]);
    expect(await listTimeline(list, owner)).toEqual([before.id]);

    const [user, listed] = [await listen(owner, "user"), await listen(owner, `list&list=${list.id}`)];
    const apart = await publish(quiet, "Only on the list");
    const [onList] = await listed.take(1);
    expect(onList).toMatchObject({ stream: ["list", list.id], event: "update" });
    expect(statusIn(onList).id).toBe(apart.id);

    // Being on another non-exclusive list still keeps an exclusive-list member out of home until exclusivity ends.
    const open = await newList(owner, "Together");
    await addTo(open, owner, quiet);
    const stillApart = await publish(quiet, "On both lists");
    expect(shown(await listed.take(1))).toEqual([[`list ${list.id}`, "update"]]);
    expect((await homeOf(owner)).map((status) => status.id)).toEqual([own.id]);

    await send(`/api/v1/lists/${list.id}`, owner, { exclusive: false }, "PUT");
    const together = await publish(quiet, "Back on home");
    expect(shown(await user.take(1))).toEqual([["user", "update"]]);
    expect(shown(await listed.take(1))).toEqual([[`list ${list.id}`, "update"]]);
    expect((await homeOf(owner)).map((status) => status.id)).toEqual([
      together.id,
      stillApart.id,
      apart.id,
      own.id,
      before.id,
    ]);

    // A deleted status is taken off the list's stream as well.
    await send(`/api/v1/statuses/${together.id}`, quiet, {}, "DELETE");
    expect(await listed.take(1)).toEqual([{ stream: ["list", list.id], event: "delete", payload: together.id }]);
    for (const socket of [user, listed]) {
      socket.ws.close();
    }
  });
});

describe("followed hashtags", () => {
  it("follows a hashtag, and lists its public statuses on the home timeline and its stream", async () => {
    const reader = await member("tagreader");
    const path = "/api/v1/tags/M3b1Followed";
    expect(await get<Tag>(path)).toEqual({ name: "m3b1followed", url: `${ORIGIN}/tags/m3b1followed`, history: [] });
    expect((await get<Tag>(path, reader)).following).toBe(false);
    expect((await call("/api/v1/tags/not%20a%20tag")).status).toBe(404);
    expect(await codeOf("/api/v1/tags/not%20a%20tag/follow", reader)).toBe(422);
    expect(await codeOf("/api/v1/tags/123/follow", reader)).toBe(422);

    const earlier = await publish(dan, "Written before the follow #m3b1followed");
    expect(await homeOf(reader)).toEqual([]);
    expect(await send<Tag>(`${path}/follow`, reader)).toMatchObject({ name: "m3b1followed", following: true });
    // Following it again changes nothing.
    await send<Tag>(`${path}/follow`, reader);
    expect((await get<Tag>(path, reader)).following).toBe(true);
    expect((await get<Tag>(path, alice)).following).toBe(false);
    expect((await get<Tag[]>("/api/v1/followed_tags", reader)).map((tag) => [tag.name, tag.following])).toEqual([
      ["m3b1followed", true],
    ]);

    const user = await listen(reader, "user");
    const open = await publish(dan, "A public one #M3b1Followed");
    expect(shown(await user.take(1))).toEqual([["user", "update"]]);
    // Only a public status that is no boost comes with the hashtag.
    await publish(dan, "An unlisted one #m3b1followed", "unlisted");
    await send(`/api/v1/statuses/${open.id}/reblog`, cara);
    await publish(dan, "Another hashtag #m3b1other");
    const last = await publish(dan, "The last one #m3b1followed");
    expect(shown(await user.take(1))).toEqual([["user", "update"]]);
    expect((await homeOf(reader)).map((status) => status.id)).toEqual([last.id, open.id, earlier.id]);

    // Nothing of an account the reader blocks.
    await onAccount(dan, "mute", reader);
    expect(await homeOf(reader)).toEqual([]);
    await onAccount(dan, "unmute", reader);

    expect(await send<Tag>(`${path}/unfollow`, reader)).toMatchObject({ following: false });
    expect(await homeOf(reader)).toEqual([]);
    expect(await get<Tag[]>("/api/v1/followed_tags", reader)).toEqual([]);
    user.ws.close();
  });

  it("pages the followed hashtags, latest first, and asks for the follow scopes", async () => {
    const reader = await member("tagpager");
    for (const name of ["first", "second", "third"]) {
      await send(`/api/v1/tags/m3b1${name}/follow`, reader);
    }
    const page = await call("/api/v1/followed_tags?limit=2", { headers: bearer(reader.token) });
    expect((await page.json<Tag[]>()).map((tag) => tag.name)).toEqual(["m3b1third", "m3b1second"]);
    expect((await get<Tag[]>(nextPage(page), reader)).map((tag) => tag.name)).toEqual(["m3b1first"]);

    const statuses = bearer(await tokenFor(reader.id, "read:statuses"));
    expect((await call("/api/v1/followed_tags")).status).toBe(401);
    expect((await call("/api/v1/followed_tags", { headers: statuses })).status).toBe(403);
    expect((await call("/api/v1/tags/m3b1first", { headers: statuses })).status).toBe(200);
    expect((await call("/api/v1/tags/m3b1first/follow", { method: "POST", headers: statuses })).status).toBe(403);
  });
});

describe("featured hashtags", () => {
  it("features hashtags on a profile with the statuses that carry them, ten at most", async () => {
    const owner = await member("featurer");
    await publish(owner, "First #M3b1Feat post");
    await publish(owner, "Second #m3b1feat post, unlisted", "unlisted");
    await publish(owner, "Followers only #m3b1feat", "private");
    await publish(owner, "Another #m3b1spare one");
    await publish(ben, "Somebody else's #m3b1feat");

    const suggested = await get<Tag[]>("/api/v1/featured_tags/suggestions", owner);
    expect(suggested.map((tag) => tag.name)).toEqual(["m3b1spare", "m3b1feat"]);
    expect(suggested[0]).toEqual({ name: "m3b1spare", url: `${ORIGIN}/tags/m3b1spare`, history: [] });

    const featured = await send<FeaturedTag>("/api/v1/featured_tags", owner, { name: "#M3b1Feat" });
    expect(featured).toEqual({
      id: featured.id,
      name: "M3b1Feat",
      url: `${ORIGIN}/@${owner.username}/tagged/m3b1feat`,
      statuses_count: "2",
      last_status_at: new Date().toISOString().slice(0, 10),
    });
    // Featuring it again answers with the same one.
    expect((await send<FeaturedTag>("/api/v1/featured_tags", owner, { name: "m3b1feat" })).id).toBe(featured.id);
    expect(await get<FeaturedTag[]>("/api/v1/featured_tags", owner)).toEqual([featured]);
    expect(await get<FeaturedTag[]>(`/api/v1/accounts/${owner.id}/featured_tags`)).toEqual([featured]);
    expect(await get<FeaturedTag[]>(`/api/v1/accounts/${owner.id}/featured_tags`, ben)).toEqual([featured]);
    expect(await get<FeaturedTag[]>(`/api/v1/accounts/${ben.id}/featured_tags`)).toEqual([]);
    expect((await call("/api/v1/accounts/1/featured_tags")).status).toBe(404);
    const suggestions = await get<Tag[]>("/api/v1/featured_tags/suggestions", owner);
    expect(suggestions.map((tag) => tag.name)).toEqual(["m3b1spare"]);
    expect(await codeOf("/api/v1/featured_tags", owner, { name: "not a tag" })).toBe(422);

    const html = await (await call(`/@${owner.username}/featured`)).text();
    expect(html).toContain("#M3b1Feat");
    expect(html).toContain(`href="/@${owner.username}/tagged/m3b1feat"`);
    expect(html).not.toContain("No hashtags yet.");
    expect(await (await call(`/@${ben.username}/featured`)).text()).toContain("No hashtags yet.");

    for (let n = 2; n <= 10; n++) {
      expect((await send<FeaturedTag>("/api/v1/featured_tags", owner, { name: `m3b1cap${n}` })).statuses_count).toBe(
        "0",
      );
    }
    const refusal = await call("/api/v1/featured_tags", { json: { name: "m3b1cap11" }, headers: bearer(owner.token) });
    expect(refusal.status).toBe(422);
    expect((await refusal.json<{ error: string }>()).error).toContain("maximum number");

    expect(await send<Doc>(`/api/v1/featured_tags/${featured.id}`, owner, {}, "DELETE")).toEqual({});
    expect(await codeOf(`/api/v1/featured_tags/${featured.id}`, owner, undefined, "DELETE")).toBe(404);
    expect((await get<FeaturedTag[]>("/api/v1/featured_tags", owner)).length).toBe(9);
    expect(await (await call(`/@${owner.username}/featured`)).text()).not.toContain("#M3b1Feat");

    const statuses = bearer(await tokenFor(owner.id, "read:statuses write:statuses"));
    expect((await call("/api/v1/featured_tags")).status).toBe(401);
    expect((await call("/api/v1/featured_tags", { headers: statuses })).status).toBe(403);
    expect((await call("/api/v1/featured_tags", { headers: statuses, json: { name: "m3b1no" } })).status).toBe(403);
  });
});

describe("filters", () => {
  it("keeps v2 filters with their keywords and statuses", async () => {
    const owner = await member("filterer");
    expect(await get<Filter[]>("/api/v2/filters", owner)).toEqual([]);
    const filter = await newFilter(owner, " Spoilers ", ["home", "public"], {
      keywords_attributes: [{ keyword: "finale" }, { keyword: "ending", whole_word: false }],
    });
    expect(filter).toEqual({
      id: filter.id,
      title: "Spoilers",
      context: ["home", "public"],
      expires_at: null,
      filter_action: "warn",
      keywords: [
        { id: filter.keywords[0]?.id, keyword: "finale", whole_word: true },
        { id: filter.keywords[1]?.id, keyword: "ending", whole_word: false },
      ],
      statuses: [],
    });
    expect(await get<Filter[]>("/api/v2/filters", owner)).toEqual([filter]);
    expect(await get<Filter>(`/api/v2/filters/${filter.id}`, owner)).toEqual(filter);

    for (const invalid of [
      { title: "No context" },
      { title: "Bad context", context: ["everywhere"] },
      { title: " ", context: ["home"] },
      { title: "Bad action", context: ["home"], filter_action: "delete" },
      { title: "Bad expiry", context: ["home"], expires_in: "soon" },
      { title: "Blank keyword", context: ["home"], keywords_attributes: [{ keyword: " " }] },
    ]) {
      expect(await codeOf("/api/v2/filters", owner, invalid), invalid.title).toBe(422);
    }

    // One request changes the filter, changes a keyword, takes one off and adds one.
    const [finale, ending] = filter.keywords;
    const changed = await send<Filter>(
      `/api/v2/filters/${filter.id}`,
      owner,
      {
        title: "Endings",
        filter_action: "hide",
        expires_in: 3600,
        keywords_attributes: [
          { id: finale?.id, keyword: "last episode", whole_word: false },
          { id: ending?.id, _destroy: true },
          { keyword: "epilogue" },
        ],
      },
      "PUT",
    );
    expect(changed).toMatchObject({ title: "Endings", context: ["home", "public"], filter_action: "hide" });
    expect(Date.parse(changed.expires_at ?? "")).toBeGreaterThan(Date.now() + 3_500_000);
    expect(changed.keywords.map((keyword) => [keyword.keyword, keyword.whole_word])).toEqual([
      ["last episode", false],
      ["epilogue", true],
    ]);
    expect(changed.keywords[0]?.id).toBe(finale?.id);
    const unknown = { keywords_attributes: [{ id: "1", keyword: "nobody's" }] };
    expect(await codeOf(`/api/v2/filters/${filter.id}`, owner, unknown, "PUT")).toBe(404);

    const keywords = `/api/v2/filters/${filter.id}/keywords`;
    const added = await send<Keyword>(keywords, owner, { keyword: "credits", whole_word: false });
    expect(added).toEqual({ id: added.id, keyword: "credits", whole_word: false });
    expect(await get<Keyword[]>(keywords, owner)).toEqual([...changed.keywords, added]);
    expect(await codeOf(keywords, owner, {})).toBe(422);
    const keyword = `/api/v2/filters/keywords/${added.id}`;
    expect(await get<Keyword>(keyword, owner)).toEqual(added);
    expect(await send<Keyword>(keyword, owner, { whole_word: true }, "PUT")).toEqual({ ...added, whole_word: true });
    expect(await send<Doc>(keyword, owner, {}, "DELETE")).toEqual({});
    expect(await codeOf(keyword, owner, undefined, "GET")).toBe(404);
    expect(await codeOf(keyword, owner, { keyword: "gone" }, "PUT")).toBe(404);

    const status = await publish(ben, "A status to filter by itself");
    const secret = await publish(ben, "Not for the filter's owner", "private");
    const statuses = `/api/v2/filters/${filter.id}/statuses`;
    const entry = await send<{ id: string; status_id: string }>(statuses, owner, { status_id: status.id });
    expect(entry).toEqual({ id: entry.id, status_id: status.id });
    // A status again is the entry it already has; one the account may not read is none.
    expect(await send<Doc>(statuses, owner, { status_id: status.id })).toEqual(entry);
    expect(await codeOf(statuses, owner, { status_id: secret.id })).toBe(404);
    expect(await get<Doc[]>(statuses, owner)).toEqual([entry]);
    expect(await get<Doc>(`/api/v2/filters/statuses/${entry.id}`, owner)).toEqual(entry);
    expect(await send<Doc>(`/api/v2/filters/statuses/${entry.id}`, owner, {}, "DELETE")).toEqual({});
    expect(await codeOf(`/api/v2/filters/statuses/${entry.id}`, owner, undefined, "DELETE")).toBe(404);
    expect(await get<Doc[]>(statuses, owner)).toEqual([]);

    // Nobody reads or changes somebody else's filters.
    expect(await get<Filter[]>("/api/v2/filters", ben)).toEqual([]);
    expect(await codeOf(`/api/v2/filters/${filter.id}`, ben, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v2/filters/${filter.id}`, ben, { title: "Mine" }, "PUT")).toBe(404);
    expect(await codeOf(keywords, ben, { keyword: "mine" })).toBe(404);
    expect(await codeOf(`/api/v2/filters/${filter.id}`, ben, undefined, "DELETE")).toBe(404);

    const reader = bearer(await tokenFor(owner.id, "read:filters"));
    expect((await call("/api/v2/filters")).status).toBe(401);
    expect((await call("/api/v2/filters", { headers: reader })).status).toBe(200);
    expect((await call("/api/v2/filters", { headers: reader, json: { title: "No", context: ["home"] } })).status).toBe(
      403,
    );
    expect((await call("/api/v1/filters", { headers: bearer(await tokenFor(owner.id, "write:filters")) })).status).toBe(
      403,
    );

    expect(await dropFilter(filter, owner)).toEqual({});
    expect(await get<Filter[]>("/api/v2/filters", owner)).toEqual([]);
  });

  it("serves each keyword as a v1 filter of the same stored filters", async () => {
    const owner = await member("legacy");
    const created = await send<LegacyFilter>("/api/v1/filters", owner, {
      phrase: "old phrase",
      context: ["home", "notifications"],
      irreversible: true,
      whole_word: false,
    });
    expect(created).toEqual({
      id: created.id,
      phrase: "old phrase",
      context: ["home", "notifications"],
      whole_word: false,
      expires_at: null,
      irreversible: true,
    });
    const [filter] = await get<Filter[]>("/api/v2/filters", owner);
    expect(filter).toMatchObject({ title: "old phrase", filter_action: "hide", context: ["home", "notifications"] });
    expect(filter?.keywords).toEqual([{ id: created.id, keyword: "old phrase", whole_word: false }]);
    expect(await codeOf("/api/v1/filters", owner, { context: ["home"] })).toBe(422);
    expect(await codeOf("/api/v1/filters", owner, { phrase: "no context" })).toBe(422);

    // A second keyword of the filter is a second v1 filter.
    const second = await send<Keyword>(`/api/v2/filters/${filter?.id}/keywords`, owner, { keyword: "another" });
    expect((await get<LegacyFilter[]>("/api/v1/filters", owner)).map((legacy) => legacy.phrase)).toEqual([
      "old phrase",
      "another",
    ]);
    expect(await get<LegacyFilter>(`/api/v1/filters/${second.id}`, owner)).toMatchObject({
      phrase: "another",
      whole_word: true,
      irreversible: true,
    });

    const changed = await send<LegacyFilter>(
      `/api/v1/filters/${created.id}`,
      owner,
      { phrase: "new phrase", irreversible: false, whole_word: true, context: ["public"], expires_in: 600 },
      "PUT",
    );
    expect(changed).toMatchObject({ phrase: "new phrase", irreversible: false, whole_word: true, context: ["public"] });
    expect(changed.id).toBe(created.id);
    expect(await get<Filter>(`/api/v2/filters/${filter?.id}`, owner)).toMatchObject({
      title: "old phrase",
      filter_action: "warn",
      context: ["public"],
    });

    // Deleting a v1 filter takes its keyword off, and the filter goes with its last one.
    expect(await send<Doc>(`/api/v1/filters/${second.id}`, owner, {}, "DELETE")).toEqual({});
    expect((await get<Filter[]>("/api/v2/filters", owner))[0]?.keywords.length).toBe(1);
    expect(await send<Doc>(`/api/v1/filters/${created.id}`, owner, {}, "DELETE")).toEqual({});
    expect(await get<Filter[]>("/api/v2/filters", owner)).toEqual([]);
    expect(await codeOf(`/api/v1/filters/${created.id}`, owner, undefined, "GET")).toBe(404);
    expect(await codeOf(`/api/v1/filters/${created.id}`, owner, undefined, "DELETE")).toBe(404);
  });

  it("says which filters a status matches where they apply, and never filters the viewer's own", async () => {
    const filter = await newFilter(alice, "Warned", ["home", "thread"], { keywords_attributes: [word("warnword")] });
    const matched = await publish(ben, "This has a WarnWord in it");
    const clean = await publish(ben, "This has nothing in it");
    const own = await publish(alice, "My own warnword");

    const expected: FilterResult = {
      filter: { id: filter.id, title: "Warned", context: ["home", "thread"], expires_at: null, filter_action: "warn" },
      keyword_matches: ["warnword"],
      status_matches: null,
    };
    expect((await inHome(alice, matched))?.filtered).toEqual([expected]);
    expect(await inHome(alice, clean)).not.toHaveProperty("filtered");
    expect(await inHome(alice, own)).not.toHaveProperty("filtered");
    // A status read by itself says every filter it matches; a list a filter does not apply in says none.
    expect((await get<Status>(`/api/v1/statuses/${matched.id}`, alice)).filtered).toEqual([expected]);
    const inPublic = (await get<Status[]>("/api/v1/timelines/public?limit=40", alice)).find(
      (status) => status.id === matched.id,
    );
    expect(inPublic).toBeDefined();
    expect(inPublic).not.toHaveProperty("filtered");
    // Nobody else's filters, and none for an anonymous viewer.
    expect(await get<Status>(`/api/v1/statuses/${matched.id}`, cara)).not.toHaveProperty("filtered");
    expect(await get<Status>(`/api/v1/statuses/${matched.id}`)).not.toHaveProperty("filtered");

    // A boost is filtered as its original, and says so on both.
    const boost = await send<Status>(`/api/v1/statuses/${matched.id}/reblog`, cara);
    const boosted = await inHome(alice, boost);
    expect(titlesOf(boosted)).toEqual(["Warned"]);
    expect(titlesOf(boosted?.reblog ?? undefined)).toEqual(["Warned"]);

    // A filter names a status by itself too.
    const entry = await send<{ id: string }>(`/api/v2/filters/${filter.id}/statuses`, alice, { status_id: clean.id });
    expect((await inHome(alice, clean))?.filtered).toEqual([
      { ...expected, keyword_matches: null, status_matches: [clean.id] },
    ]);
    await send(`/api/v2/filters/statuses/${entry.id}`, alice, {}, "DELETE");
    expect(await inHome(alice, clean)).not.toHaveProperty("filtered");
    await dropFilter(filter, alice);
    expect(await inHome(alice, matched)).not.toHaveProperty("filtered");
  });

  it("matches whole words by Unicode word boundaries, and stops when the filter runs out", async () => {
    const whole = await newFilter(alice, "Whole", ["home"], {
      keywords_attributes: [word("cat", true), word("naïve", true), word("c++", true), word("猫", true)],
    });
    const part = await newFilter(alice, "Part", ["home"], { keywords_attributes: [word("cat"), word("猫")] });
    const cases: [string, string[]][] = [
      ["My cat sleeps", ["Whole", "Part"]],
      ["CAT.", ["Whole", "Part"]],
      ["Do not concatenate", ["Part"]],
      ["Wildcats and cat_like things", ["Part"]],
      ["So naïve!", ["Whole"]],
      ["Thinking naïvely", []],
      // A keyword that ends in no word character is bounded at its start alone.
      ["I write c++17", ["Whole"]],
      ["An abc++ compiler", []],
      ["子猫です", ["Part"]],
      ["「猫」です", ["Whole", "Part"]],
      ["No animals here", []],
    ];
    for (const [text, titles] of cases) {
      expect(titlesOf(await inHome(alice, await publish(ben, text))), text).toEqual(titles);
    }
    // The warning and an attachment's description are matched as the text is, a remote status by its plain text.
    const warned = await publish(ben, "Nothing to see", "public", { spoiler_text: "About my cat" });
    expect(titlesOf(await inHome(alice, warned))).toEqual(["Whole", "Part"]);
    const account = await remoteAccount("zoe", alice);
    await followRemote(alice, "zoe", account);
    const html = { content: "<p>A wild<br>c<b>a</b>t appears</p>", attachment: [image("A picture of a 猫")] };
    await create("zoe", note("zoe", 1, html));
    const [fromRemote] = await homeOf(alice);
    expect(fromRemote?.account.acct).toBe("zoe@remote.example");
    expect(fromRemote?.filtered?.map((result) => [result.filter.title, result.keyword_matches])).toEqual([
      ["Whole", ["cat", "猫"]],
      ["Part", ["cat", "猫"]],
    ]);

    // A filter that ran out is still listed, and matches nothing.
    const expired = await send<Filter>(`/api/v2/filters/${part.id}`, alice, { expires_in: 0 }, "PUT");
    expect(Date.parse(expired.expires_at ?? "")).toBeLessThanOrEqual(Date.now());
    expect(titlesOf(await inHome(alice, warned))).toEqual(["Whole"]);
    // An empty expires_in lifts the expiry.
    const lifted = await call(`/api/v2/filters/${part.id}`, {
      method: "PUT",
      form: { expires_in: "" },
      headers: bearer(alice.token),
    });
    expect((await lifted.json<Filter>()).expires_at).toBeNull();
    expect(titlesOf(await inHome(alice, warned))).toEqual(["Whole", "Part"]);
    for (const filter of [whole, part]) {
      await dropFilter(filter, alice);
    }
  });

  it("leaves a status a filter hides out of each list the filter applies in", async () => {
    const list = await newList(alice, "Filtered");
    await addTo(list, alice, ben);
    const root = await publish(alice, "A thread to answer");
    const hidden = await replyTo(ben, root, `@${alice.username} this is a hideword`);
    const boost = await send<Status>(`/api/v1/statuses/${hidden.id}/reblog`, cara);
    const lists: Record<string, string> = {
      home: "/api/v1/timelines/home?limit=40",
      list: `/api/v1/timelines/list/${list.id}`,
      public: "/api/v1/timelines/public?limit=40",
      account: `/api/v1/accounts/${ben.id}/statuses`,
    };
    const listed = async (path: string) => (await idsOf(path, alice)).includes(hidden.id);
    const inThread = async (who: Member) =>
      (await get<{ descendants: Status[] }>(`/api/v1/statuses/${root.id}/context`, who)).descendants.map(
        (status) => status.id,
      );
    const mentions = async () =>
      (await get<Notification[]>("/api/v1/notifications?types[]=mention", alice)).map((told) => told.status?.id);
    for (const path of Object.values(lists)) {
      expect(await listed(path), path).toBe(true);
    }
    expect(await mentions()).toContain(hidden.id);

    const everywhere = ["home", "notifications", "public", "thread", "account"];
    const filter = await newFilter(alice, "Hidden", ["home"], {
      filter_action: "hide",
      keywords_attributes: [word("hideword")],
    });
    // Hidden where the filter applies only: on the home and list timelines, the boost with its original.
    expect(await listed(lists.home ?? "")).toBe(false);
    expect(await inHome(alice, boost)).toBeUndefined();
    expect(await listed(lists.list ?? "")).toBe(false);
    for (const elsewhere of [lists.public, lists.account]) {
      expect(await listed(elsewhere ?? ""), elsewhere).toBe(true);
    }
    expect(await inThread(alice)).toEqual([hidden.id]);
    expect(await mentions()).toContain(hidden.id);

    await send(`/api/v2/filters/${filter.id}`, alice, { context: everywhere }, "PUT");
    for (const path of Object.values(lists)) {
      expect(await listed(path), path).toBe(false);
    }
    expect(await inThread(alice)).toEqual([]);
    expect(await mentions()).not.toContain(hidden.id);
    // The status itself is still read, and says what hides it; other viewers read every list as before.
    expect(titlesOf(await get<Status>(`/api/v1/statuses/${hidden.id}`, alice))).toEqual(["Hidden"]);
    expect(await inThread(cara)).toEqual([hidden.id]);
    expect((await idsOf(lists.public ?? "")).includes(hidden.id)).toBe(true);

    // The same filter as a warning shows the status again, with the filter on it.
    await send(`/api/v2/filters/${filter.id}`, alice, { filter_action: "warn" }, "PUT");
    for (const path of Object.values(lists)) {
      const found = (await get<Status[]>(path, alice)).find((status) => status.id === hidden.id);
      expect(titlesOf(found), path).toEqual(["Hidden"]);
    }
    const [told] = await get<Notification[]>("/api/v1/notifications?types[]=mention", alice);
    expect(told?.status?.id).toBe(hidden.id);
    expect(titlesOf(told?.status)).toEqual(["Hidden"]);
    await dropFilter(filter, alice);
    await send(`/api/v1/lists/${list.id}`, alice, {}, "DELETE");
  });

  it("filters the streams as the lists, and tells them when the filters change", async () => {
    const watcher = await member("watcher");
    await onAccount(ben, "follow", watcher);
    const [user, open, told] = [
      await listen(watcher, "user"),
      await listen(watcher, "public"),
      await listen(watcher, "user:notification"),
    ];
    const filter = await newFilter(watcher, "Stream", ["home", "notifications"], {
      filter_action: "hide",
      keywords_attributes: [word("streamword")],
    });
    expect(await user.take(1)).toEqual([{ stream: ["user"], event: "filters_changed" }]);

    // Hidden on the home stream and from the notifications; the public stream is no place the filter applies in.
    const hidden = await publish(ben, `@${watcher.username} a streamword`);
    const [onPublic] = await open.take(1);
    expect(statusIn(onPublic).id).toBe(hidden.id);
    expect(statusIn(onPublic)).not.toHaveProperty("filtered");

    await send(`/api/v2/filters/${filter.id}`, watcher, { filter_action: "warn" }, "PUT");
    expect(shown(await user.take(1))).toEqual([["user", "filters_changed"]]);
    const warned = await publish(ben, `@${watcher.username} another streamword`);
    const frames = await user.take(2);
    expect(shown(frames)).toEqual([
      ["user", "update"],
      ["user", "notification"],
    ]);
    expect(statusIn(frames[0]).id).toBe(warned.id);
    expect(titlesOf(statusIn(frames[0]))).toEqual(["Stream"]);
    const notification = JSON.parse((await told.take(1))[0]?.payload ?? "{}") as Notification;
    expect(notification.status?.id).toBe(warned.id);
    expect(titlesOf(notification.status)).toEqual(["Stream"]);
    expect(statusIn((await open.take(1))[0])).not.toHaveProperty("filtered");

    // Every change of the filters is told, a v1 one and a keyword's as well.
    const legacy = await send<LegacyFilter>("/api/v1/filters", watcher, { phrase: "legacy", context: ["home"] });
    await send(`/api/v1/filters/${legacy.id}`, watcher, {}, "DELETE");
    await send(`/api/v2/filters/${filter.id}/keywords`, watcher, { keyword: "more" });
    await dropFilter(filter, watcher);
    expect(shown(await user.take(4))).toEqual(Array.from({ length: 4 }, () => ["user", "filters_changed"]));
    for (const socket of [user, open, told]) {
      socket.ws.close();
    }
  });
});

describe("markers and preferences", () => {
  it("keeps how far an account read its home timeline and its notifications", async () => {
    const reader = await member("marker");
    const both = "/api/v1/markers?timeline[]=home&timeline[]=notifications";
    expect(await get<Doc>(both, reader)).toEqual({});

    const first = await send<Record<string, Marker>>("/api/v1/markers", reader, { home: { last_read_id: "103" } });
    expect(first).toEqual({ home: { last_read_id: "103", version: 0, updated_at: first.home?.updated_at } });
    expect(Date.parse(first.home?.updated_at ?? "")).toBeLessThanOrEqual(Date.now());
    const second = await call("/api/v1/markers", {
      form: { "home[last_read_id]": "210", "notifications[last_read_id]": "7" },
      headers: bearer(reader.token),
    });
    expect(await second.json<Record<string, Marker>>()).toMatchObject({
      home: { last_read_id: "210", version: 1 },
      notifications: { last_read_id: "7", version: 0 },
    });
    expect(await get<Record<string, Marker>>(both, reader)).toMatchObject({
      home: { last_read_id: "210", version: 1 },
      notifications: { last_read_id: "7", version: 0 },
    });
    expect(Object.keys(await get<Doc>("/api/v1/markers?timeline=notifications", reader))).toEqual(["notifications"]);
    expect(await get<Doc>("/api/v1/markers", reader)).toEqual({});
    // An id that is none marks nothing, and nobody reads somebody else's markers.
    expect(await send<Doc>("/api/v1/markers", reader, { home: { last_read_id: "latest" } })).toEqual({});
    expect(await get<Doc>(both, ben)).toEqual({});

    const statuses = bearer(await tokenFor(reader.id, "read:statuses"));
    expect((await call("/api/v1/markers")).status).toBe(401);
    expect((await call(both, { headers: statuses })).status).toBe(200);
    expect((await call("/api/v1/markers", { headers: statuses, json: { home: { last_read_id: "1" } } })).status).toBe(
      403,
    );
  });

  it("answers an account's preferences from its posting defaults", async () => {
    const owner = await member("preferring");
    expect(await get<Doc>("/api/v1/preferences", owner)).toEqual({
      "posting:default:visibility": "public",
      "posting:default:sensitive": false,
      "posting:default:language": null,
      "reading:expand:media": "default",
      "reading:expand:spoilers": false,
    });
    const source = { privacy: "unlisted", sensitive: true, language: "ja" };
    await send("/api/v1/accounts/update_credentials", owner, { source }, "PATCH");
    expect(await get<Doc>("/api/v1/preferences", owner)).toMatchObject({
      "posting:default:visibility": "unlisted",
      "posting:default:sensitive": true,
      "posting:default:language": "ja",
    });
    expect((await call("/api/v1/preferences")).status).toBe(401);
    const profile = bearer(await tokenFor(owner.id, "profile"));
    expect((await call("/api/v1/preferences", { headers: profile })).status).toBe(200);
    const statuses = bearer(await tokenFor(owner.id, "read:statuses"));
    expect((await call("/api/v1/preferences", { headers: statuses })).status).toBe(403);
  });
});

function note(name: string, n: number, more: Doc = {}): Doc & { id: string } {
  return {
    id: `${REMOTE}/users/${name}/statuses/${n}`,
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${n} of ${name}</p>`,
    published: new Date().toISOString(),
    url: `${REMOTE}/@${name}/${n}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
}

const image = (name: string) => ({ type: "Document", mediaType: "image/jpeg", url: `${REMOTE}/files/m3b1.jpg`, name });

async function inbox(name: string, activity: Doc): Promise<void> {
  const response = await deliverSigned(remote, name, { "@context": AS, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const create = (name: string, object: Doc & { id: string }) =>
  inbox(name, { id: `${object.id}/activity`, type: "Create", object });

// A new actor on the other server, as CoreStore caches it once `who` looked it up.
async function remoteAccount(name: string, who: Member): Promise<Account> {
  addActor(remote, name);
  const path = `/api/v2/search?resolve=true&type=accounts&q=@${name}@remote.example`;
  const [found] = (await get<{ accounts: Account[] }>(path, who)).accounts;
  expect(found?.acct, name).toBe(`${name}@remote.example`);
  return found as Account;
}

// `who` follows the remote account, whose server accepts.
async function followRemote(who: Member, name: string, account: Account): Promise<void> {
  remote.queued.splice(0);
  await onAccount(account, "follow", who);
  const follow = remote.queued.splice(0)[0]?.activity;
  await inbox(name, { id: `${REMOTE}/activities/accept-${who.username}-${name}`, type: "Accept", object: follow });
  const [relation] = await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${account.id}`, who);
  expect(relation?.following, name).toBe(true);
}

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import type { Account, Conversation, MutedAccount, Notification, Relationship, Status } from "../src/mastodon/types";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./federation-support";
import {
  AS,
  bearer,
  bootInstance,
  type Doc,
  type Frame,
  get,
  idsOf,
  listen,
  type Member,
  member,
  nextPage,
  publish,
  send,
  teardown,
  tokenFor,
} from "./harness";
import { call } from "./support";

// The terms Mastodon's documents declare beside the ActivityStreams context.
const MASTODON_CONTEXT = [
  AS,
  "https://w3id.org/security/v1",
  { Hashtag: "as:Hashtag", movedTo: { "@id": "as:movedTo", "@type": "@id" } },
];

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;

const codeOf = async (path: string, who: Member, json: unknown = {}, method = "POST") =>
  (await call(path, { json, method, headers: bearer(who) })).status;

const statusOf = (id: string, who?: Member) => get<Status>(`/api/v1/statuses/${id}`, who);
const onStatus = (status: { id: string }, action: string, who: Member) =>
  send<Status>(`/api/v1/statuses/${status.id}/${action}`, who);
const onAccount = (target: { id: string }, action: string, who: Member, json: unknown = {}) =>
  send<Relationship>(`/api/v1/accounts/${target.id}/${action}`, who, json);
const relationOf = async (who: Member, target: { id: string }) =>
  (await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${target.id}`, who))[0];
const accountOf = (target: { id: string }, who?: Member) => get<Account>(`/api/v1/accounts/${target.id}`, who);
const notificationsOf = async (who: Member) =>
  (await get<Notification[]>("/api/v1/notifications", who)).map(
    (told) => `${told.type}:${told.account.username}:${told.status?.id ?? ""}`,
  );

const sent = (): DeliveryMessage[] => remote.queued.splice(0);
const typesOf = (messages: DeliveryMessage[]) => messages.map((message) => String(message.activity.type));
const handle = (name: string) => `${name}@remote.example`;

function note(name: string, n: number | string, more: Doc = {}): Doc & { id: string } {
  return {
    id: `${REMOTE}/users/${name}/statuses/${n}`,
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${n} of ${name}</p>`,
    published: "2026-12-10T00:00:00Z",
    url: `${REMOTE}/@${name}/${n}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
}

async function inbox(name: string, activity: Doc): Promise<void> {
  const response = await deliverSigned(remote, name, { "@context": MASTODON_CONTEXT, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const create = (name: string, object: Doc & { id: string }) =>
  inbox(name, { id: `${object.id}/activity`, type: "Create", object });
const act = (name: string, type: string, id: string, object: unknown, more: Doc = {}) =>
  inbox(name, { id: `${REMOTE}/activities/${id}`, type, object, ...more });
const mentioning = (who: Member) => ({ tag: [{ type: "Mention", href: who.uri, name: `@${who.username}` }] });

// A new actor on the other server, as CoreStore caches it once `who` looked it up.
async function remoteAccount(name: string, who: Member, overrides: Doc = {}): Promise<Account> {
  addActor(remote, name, overrides);
  const path = `/api/v2/search?resolve=true&type=accounts&q=@${handle(name)}`;
  const [found] = (await get<{ accounts: Account[] }>(path, who)).accounts;
  expect(found?.acct, name).toBe(handle(name));
  return found as Account;
}

// `who` follows the remote account, whose server accepts.
async function followRemote(who: Member, name: string, account: Account): Promise<void> {
  sent();
  await onAccount(account, "follow", who);
  await act(name, "Accept", `accept-${who.username}-${name}`, sent()[0]?.activity);
  expect((await relationOf(who, account))?.following, name).toBe(true);
}

const shown = (frames: Frame[]) => frames.map((frame) => [frame.stream?.join(" "), frame.event]);
const payloadOf = <T>(frame: Frame | undefined) => JSON.parse(frame?.payload ?? "{}") as T;

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
});

afterAll(teardown);

describe("bookmarks", () => {
  it("lists what an account bookmarked, latest bookmark first, and says so on each status", async () => {
    const [first, second, third] = [
      await publish(alice, "Bookmark me 1", "public"),
      await publish(alice, "Bookmark me 2", "public"),
      await publish(alice, "Bookmark me 3", "public"),
    ];
    // Bookmarked out of the order they were written in, and one of them twice.
    for (const status of [second, first, third, first]) {
      expect(await onStatus(status, "bookmark", ben)).toMatchObject({ id: status.id, bookmarked: true });
    }
    const page = await call("/api/v1/bookmarks?limit=2", { headers: bearer(ben) });
    expect((await page.json<Status[]>()).map((status) => status.id)).toEqual([third.id, first.id]);
    expect(await idsOf(nextPage(page), ben)).toEqual([second.id]);

    expect((await statusOf(first.id, ben)).bookmarked).toBe(true);
    expect((await statusOf(first.id, cara)).bookmarked).toBe(false);
    expect(await statusOf(first.id)).not.toHaveProperty("bookmarked");
    expect(await idsOf("/api/v1/bookmarks", cara)).toEqual([]);

    // A boost's id stands for its original.
    const boost = await onStatus(second, "reblog", cara);
    expect(await onStatus(boost, "unbookmark", ben)).toMatchObject({ id: second.id, bookmarked: false });
    expect(await onStatus(second, "unbookmark", ben)).toMatchObject({ bookmarked: false });
    expect(await idsOf("/api/v1/bookmarks", ben)).toEqual([third.id, first.id]);

    // A deleted status leaves the list with its bookmark.
    await send(`/api/v1/statuses/${third.id}`, alice, {}, "DELETE");
    expect(await idsOf("/api/v1/bookmarks", ben)).toEqual([first.id]);
  });

  it("asks for the bookmark scopes", async () => {
    const status = await publish(alice, "Scoped bookmark", "public");
    const reader = bearer({ token: await tokenFor(ben.id, "read write:statuses") });
    const writer = bearer({ token: await tokenFor(ben.id, "write:bookmarks read:statuses") });
    const path = `/api/v1/statuses/${status.id}/bookmark`;
    expect((await call(path, { method: "POST", headers: reader })).status).toBe(403);
    expect((await call(path, { method: "POST", headers: writer })).status).toBe(200);
    expect((await call("/api/v1/bookmarks", { headers: writer })).status).toBe(403);
    expect((await call("/api/v1/bookmarks", { headers: reader })).status).toBe(200);
    expect((await call("/api/v1/bookmarks")).status).toBe(401);
    expect(await codeOf("/api/v1/statuses/1/bookmark", ben)).toBe(404);
  });
});

describe("pinned statuses", () => {
  it("pins an account's own public and unlisted statuses, five at most", async () => {
    const owner = await member("pinner");
    const open = await publish(owner, "Pinned in public", "public");
    const unlisted = await publish(owner, "Pinned unlisted", "unlisted");
    const closed = await publish(owner, "Followers only", "private");
    const foreign = await publish(ben, "Somebody else's", "public");
    const boost = await onStatus(foreign, "reblog", owner);

    expect(await onStatus(open, "pin", owner)).toMatchObject({ id: open.id, pinned: true });
    expect(await onStatus(unlisted, "pin", owner)).toMatchObject({ pinned: true });
    for (const refused of [closed, foreign, boost]) {
      expect(await codeOf(`/api/v1/statuses/${refused.id}/pin`, owner), refused.id).toBe(422);
    }
    // Nobody pins for somebody else.
    expect(await codeOf(`/api/v1/statuses/${open.id}/pin`, ben)).toBe(422);

    const pinned = `/api/v1/accounts/${owner.id}/statuses?pinned=true`;
    expect(await idsOf(pinned, owner)).toEqual([unlisted.id, open.id]);
    expect(await idsOf(pinned)).toEqual([unlisted.id, open.id]);
    expect((await get<Status[]>(pinned, owner)).map((status) => status.pinned)).toEqual([true, true]);
    expect((await get<Status[]>(pinned, ben))[0]).not.toHaveProperty("pinned");
    expect((await statusOf(closed.id, owner)).pinned).toBe(false);
    expect((await statusOf(open.id, owner)).pinned).toBe(true);

    const more = [];
    for (const n of [3, 4, 5]) {
      more.push(await onStatus(await publish(owner, `Pin ${n}`, "public"), "pin", owner));
    }
    const sixth = await publish(owner, "One too many", "public");
    const refusal = await call(`/api/v1/statuses/${sixth.id}/pin`, { method: "POST", headers: bearer(owner) });
    expect(refusal.status).toBe(422);
    expect((await refusal.json<{ error: string }>()).error).toContain("maximum number");
    // Pinning a pinned status again is no sixth pin.
    expect(await onStatus(open, "pin", owner)).toMatchObject({ pinned: true });

    expect(await onStatus(open, "unpin", owner)).toMatchObject({ id: open.id, pinned: false });
    expect(await onStatus(sixth, "pin", owner)).toMatchObject({ pinned: true });
    const expected = [sixth, ...more.toReversed(), unlisted].map((status) => status.id);
    expect(await idsOf(pinned, owner)).toEqual(expected);
  });

  it("shows the pins above the first page of the profile", async () => {
    const owner = await member("profiled");
    const old = await publish(owner, "An old post worth keeping on top", "public");
    await publish(owner, "A followers-only post", "private");
    const recent = await publish(owner, "The most recent post", "public");
    const before = await (await call(`/@${owner.username}`)).text();
    expect(before).not.toContain("Pinned");

    await onStatus(old, "pin", owner);
    const html = await (await call(`/@${owner.username}`)).text();
    const places = [...html.matchAll(/An old post worth keeping on top|The most recent post|Pinned/g)].map(
      ([text]) => text,
    );
    // The pin with its label, then the profile's posts as before.
    expect(places.slice(-4)).toEqual([
      "Pinned",
      "An old post worth keeping on top",
      "The most recent post",
      "An old post worth keeping on top",
    ]);
    expect(html).not.toContain("A followers-only post");

    // No other page and no other tab repeats them.
    const later = await (await call(`/@${owner.username}?max_id=${recent.id}`)).text();
    expect(later).toContain("An old post worth keeping on top");
    expect(later).not.toContain("Pinned");
    expect(await (await call(`/@${owner.username}/with_replies`)).text()).not.toContain("Pinned");
  });
});

describe("thread mutes", () => {
  it("mutes a whole thread for one account: its marks and its notifications", async () => {
    const author = await member("threader");
    const root = await publish(author, "The start of a thread", "public");
    const reply = await publish(ben, `@${author.username} a first answer`, "public", { in_reply_to_id: root.id });
    expect(await notificationsOf(author)).toEqual([`mention:${ben.username}:${reply.id}`]);

    // Muting any status of the thread mutes the thread.
    expect(await onStatus(reply, "mute", author)).toMatchObject({ id: reply.id, muted: true });
    expect((await statusOf(root.id, author)).muted).toBe(true);
    expect((await statusOf(root.id, ben)).muted).toBe(false);

    const deeper = await publish(cara, `@${author.username} a second answer`, "public", { in_reply_to_id: reply.id });
    expect((await statusOf(deeper.id, author)).muted).toBe(true);
    await onStatus(root, "favourite", cara);
    const elsewhere = await publish(cara, `@${author.username} about something else`, "public");
    expect((await statusOf(elsewhere.id, author)).muted).toBe(false);
    expect(await notificationsOf(author)).toEqual([
      `mention:${cara.username}:${elsewhere.id}`,
      `mention:${ben.username}:${reply.id}`,
    ]);

    expect(await onStatus(deeper, "unmute", author)).toMatchObject({ id: deeper.id, muted: false });
    expect((await statusOf(root.id, author)).muted).toBe(false);
    const heard = await publish(cara, `@${author.username} a third answer`, "public", { in_reply_to_id: root.id });
    expect((await notificationsOf(author))[0]).toBe(`mention:${cara.username}:${heard.id}`);

    const scoped = bearer({ token: await tokenFor(author.id, "read write:statuses") });
    expect((await call(`/api/v1/statuses/${root.id}/mute`, { method: "POST", headers: scoped })).status).toBe(403);
  });
});

describe("conversations", () => {
  const conversationsOf = (who: Member, query = "") => get<Conversation[]>(`/api/v1/conversations${query}`, who);

  it("groups direct statuses by who they are exchanged with, and tells the streams", async () => {
    const [ann, bob, cyd] = [await member("ann"), await member("bob"), await member("cyd")];
    const heard = await listen(bob, "direct");
    const said = await listen(ann, "direct");

    const hello = await publish(ann, `@${bob.username} hello`, "direct");
    const [mine] = await conversationsOf(ann);
    expect(mine).toMatchObject({ unread: false, last_status: { id: hello.id } });
    expect(mine?.accounts.map((account) => account.id)).toEqual([bob.id]);
    const [theirs] = await conversationsOf(bob);
    expect(theirs).toMatchObject({ unread: true, last_status: { id: hello.id } });
    expect(theirs?.accounts.map((account) => account.id)).toEqual([ann.id]);
    expect(await conversationsOf(cyd)).toEqual([]);

    const toBob = await heard.take(2);
    expect(shown(toBob)).toEqual([
      ["direct", "update"],
      ["direct", "conversation"],
    ]);
    expect(payloadOf<Conversation>(toBob[1])).toEqual(theirs);
    const toAnn = await said.take(2);
    expect(shown(toAnn)).toEqual([
      ["direct", "update"],
      ["direct", "conversation"],
    ]);
    expect(payloadOf<Conversation>(toAnn[1])).toEqual(mine);

    // Another set of accounts is another conversation; an answer moves the first one back to the top, unread for
    // the one who did not write it, under the id it always had.
    const group = await publish(ann, `@${bob.username} @${cyd.username} all three`, "direct");
    expect((await conversationsOf(ann)).map((conversation) => conversation.last_status?.id)).toEqual([
      group.id,
      hello.id,
    ]);
    const answer = await publish(bob, `@${ann.username} hello back`, "direct", { in_reply_to_id: hello.id });
    const listed = await conversationsOf(ann);
    expect(listed.map((conversation) => conversation.last_status?.id)).toEqual([answer.id, group.id]);
    expect(listed[0]).toMatchObject({ id: mine?.id, unread: true });
    expect((await conversationsOf(bob))[0]).toMatchObject({ id: theirs?.id, unread: false });
    expect((await conversationsOf(cyd))[0]?.accounts.map((account) => account.id).toSorted()).toEqual(
      [ann.id, bob.id].toSorted(),
    );
    heard.ws.close();
    said.ws.close();

    const page = await call("/api/v1/conversations?limit=1", { headers: bearer(ann) });
    expect((await page.json<Conversation[]>()).map((conversation) => conversation.id)).toEqual([mine?.id]);
    const older = await get<Conversation[]>(nextPage(page), ann);
    expect(older.map((conversation) => conversation.last_status?.id)).toEqual([group.id]);

    const read = `/api/v1/conversations/${mine?.id ?? ""}/read`;
    expect(await send<Conversation>(read, ann)).toMatchObject({ id: mine?.id, unread: false });
    expect((await conversationsOf(ann))[0]?.unread).toBe(false);
    // A conversation is its owner's alone.
    expect(await codeOf(read, bob)).toBe(404);
    expect(await codeOf(`/api/v1/conversations/${mine?.id ?? ""}`, bob, {}, "DELETE")).toBe(404);

    expect(await send(`/api/v1/conversations/${mine?.id ?? ""}`, ann, {}, "DELETE")).toEqual({});
    expect((await conversationsOf(ann)).map((conversation) => conversation.last_status?.id)).toEqual([group.id]);
    expect((await statusOf(answer.id, ann)).id).toBe(answer.id);
    expect((await conversationsOf(bob))[0]?.id).toBe(theirs?.id);
    await publish(bob, `@${ann.username} once more`, "direct");
    expect((await conversationsOf(ann))[0]).toMatchObject({ unread: true, accounts: [{ id: bob.id }] });

    const scoped = bearer({ token: await tokenFor(ann.id, "read write:statuses") });
    expect((await call(read, { method: "POST", headers: scoped })).status).toBe(403);
  });

  it("takes in another server's direct note, unless its author was silenced", async () => {
    const [dee, eli] = [await member("dee"), await member("eli")];
    const rita = await remoteAccount("dm_rita", dee);
    const direct = (n: number, to: Member) =>
      create("dm_rita", note("dm_rita", n, { to: [to.uri], cc: [], ...mentioning(to) }));

    await direct(1, dee);
    const [conversation] = await conversationsOf(dee);
    expect(conversation).toMatchObject({ unread: true, accounts: [{ id: rita.id, acct: handle("dm_rita") }] });
    expect(conversation?.last_status).toMatchObject({ visibility: "direct", content: "<p>Note 1 of dm_rita</p>" });

    await onAccount(rita, "mute", eli);
    await direct(2, eli);
    expect(await conversationsOf(eli)).toEqual([]);
    expect(await notificationsOf(eli)).toEqual([]);
  });
});

describe("endorsements and notes", () => {
  it("endorses followed accounts on the profile, for as long as they are followed", async () => {
    const [fan, star, other] = [await member("fan"), await member("star"), await member("other")];
    const refusal = await call(`/api/v1/accounts/${star.id}/pin`, { method: "POST", headers: bearer(fan) });
    expect(refusal.status).toBe(422);
    expect((await refusal.json<{ error: string }>()).error).toContain("already following");
    expect(await codeOf(`/api/v1/accounts/${fan.id}/pin`, fan)).toBe(422);
    expect(await codeOf("/api/v1/accounts/1/pin", fan)).toBe(404);

    await onAccount(star, "follow", fan);
    await onAccount(other, "follow", fan);
    expect(await onAccount(star, "pin", fan)).toMatchObject({ id: star.id, endorsed: true, following: true });
    expect(await onAccount(other, "pin", fan)).toMatchObject({ endorsed: true });
    expect((await relationOf(fan, star))?.endorsed).toBe(true);
    expect((await relationOf(star, fan))?.endorsed).toBe(false);

    const page = await call("/api/v1/endorsements?limit=1", { headers: bearer(fan) });
    expect((await page.json<Account[]>()).map((account) => account.id)).toEqual([other.id]);
    expect(await idsOf(nextPage(page), fan)).toEqual([star.id]);

    const featured = await call(`/@${fan.username}/featured`);
    expect(featured.status).toBe(200);
    const html = await featured.text();
    expect(html).toContain(`@${star.username}`);
    expect(html).toContain(`@${other.username}`);
    expect(html).not.toContain("No accounts yet.");
    expect(await (await call(`/@${star.username}/featured`)).text()).toContain("No accounts yet.");

    expect(await onAccount(other, "unpin", fan)).toMatchObject({ endorsed: false, following: true });
    expect(await onAccount(star, "unfollow", fan)).toMatchObject({ endorsed: false, following: false });
    expect(await idsOf("/api/v1/endorsements", fan)).toEqual([]);
    expect(await (await call(`/@${fan.username}/featured`)).text()).toContain("No accounts yet.");
  });

  it("keeps a private note on an account", async () => {
    const comment = "Met at the conference — é 🎉";
    expect(await onAccount(ben, "note", alice, { comment })).toMatchObject({ id: ben.id, note: comment });
    expect((await relationOf(alice, ben))?.note).toBe(comment);
    expect((await relationOf(ben, alice))?.note).toBe("");
    expect((await relationOf(cara, ben))?.note).toBe("");
    expect(await codeOf(`/api/v1/accounts/${ben.id}/note`, alice, { comment: "🎉".repeat(2001) })).toBe(422);
    expect(await onAccount(ben, "note", alice, { comment: "🎉".repeat(2000) })).toMatchObject({
      note: "🎉".repeat(2000),
    });
    expect(await onAccount(ben, "note", alice)).toMatchObject({ note: "" });
  });
});

describe("blocks", () => {
  it("cuts two local accounts off from each other", async () => {
    const [ada, bea, onlooker] = [await member("ada"), await member("bea"), await member("onlooker")];
    await onAccount(bea, "follow", ada);
    await onAccount(ada, "follow", bea);
    await onAccount(ada, "follow", onlooker);
    await onAccount(bea, "pin", ada);
    const mine = await publish(ada, "Ada writes #blocktag", "public");
    await onStatus(mine, "favourite", bea);
    const fromOnlooker = `follow:${onlooker.username}:`;
    expect(await notificationsOf(ada)).toEqual([
      `favourite:${bea.username}:${mine.id}`,
      fromOnlooker,
      `follow:${bea.username}:`,
    ]);
    const watching = await listen(ada, "public:local");

    expect(await codeOf(`/api/v1/accounts/${ada.id}/block`, ada)).toBe(422);
    expect(await onAccount(bea, "block", ada)).toMatchObject({
      blocking: true,
      blocked_by: false,
      following: false,
      followed_by: false,
      endorsed: false,
    });
    expect(await relationOf(bea, ada)).toMatchObject({ blocking: false, blocked_by: true, following: false });
    expect(await accountOf(ada)).toMatchObject({ followers_count: 1, following_count: 0 });
    expect(await accountOf(bea)).toMatchObject({ followers_count: 0, following_count: 0 });
    expect(await idsOf("/api/v1/blocks", ada)).toEqual([bea.id]);
    expect(await idsOf("/api/v1/blocks", bea)).toEqual([]);
    // What the blocked account did leaves the blocker's notifications.
    expect(await notificationsOf(ada)).toEqual([fromOnlooker]);

    // Neither follows the other again while the block stands.
    expect(await codeOf(`/api/v1/accounts/${ada.id}/follow`, bea)).toBe(403);
    expect(await codeOf(`/api/v1/accounts/${bea.id}/follow`, ada)).toBe(403);

    // Neither reads the other on a timeline, in a search or on a stream, and the blocked one not at all.
    const theirs = await publish(bea, `Bea writes #blocktag to @${ada.username}`, "public");
    const neutral = await publish(onlooker, "An onlooker writes #blocktag", "public");
    const seen = await watching.take(1);
    expect(shown(seen)).toEqual([["public:local", "update"]]);
    expect(payloadOf<Status>(seen[0]).id).toBe(neutral.id);
    watching.ws.close();
    const tagged = "/api/v1/timelines/tag/blocktag";
    expect(await idsOf(tagged, ada)).toEqual([neutral.id, mine.id]);
    expect(await idsOf(tagged, bea)).toEqual([neutral.id, theirs.id]);
    expect(await idsOf(tagged, onlooker)).toEqual([neutral.id, theirs.id, mine.id]);
    expect(await idsOf(`/api/v1/accounts/${ada.id}/statuses`, bea)).toEqual([]);
    expect((await call(`/api/v1/statuses/${mine.id}`, { headers: bearer(bea) })).status).toBe(404);
    expect(await codeOf(`/api/v1/statuses/${mine.id}/favourite`, bea)).toBe(404);
    expect(await notificationsOf(ada)).toEqual([fromOnlooker]);
    const found = await get<{ accounts: Account[]; statuses: Status[] }>("/api/v2/search?q=blocktag", ada);
    expect(found.statuses.map((status) => status.id)).toEqual([neutral.id, mine.id]);
    const people = await get<{ accounts: Account[] }>(`/api/v2/search?q=${bea.username}`, ada);
    expect(people.accounts).toEqual([]);
    const boost = await onStatus(theirs, "reblog", onlooker);
    expect(await idsOf("/api/v1/timelines/home", ada)).not.toContain(boost.id);
    expect(await idsOf("/api/v1/timelines/home", onlooker)).toContain(boost.id);

    expect(await onAccount(bea, "unblock", ada)).toMatchObject({ blocking: false, following: false });
    expect(await idsOf("/api/v1/blocks", ada)).toEqual([]);
    expect(await idsOf(tagged, ada)).toEqual([neutral.id, theirs.id, mine.id]);
    expect((await statusOf(mine.id, bea)).id).toBe(mine.id);
    expect(await onAccount(ada, "follow", bea)).toMatchObject({ following: true });
  });

  it("tells a blocked account's server, and takes the block back", async () => {
    const blocker = await member("blocker");
    const tess = await remoteAccount("tess", blocker);
    await followRemote(blocker, "tess", tess);
    await act("tess", "Follow", "follow-tess-blocker", blocker.uri);
    expect(await relationOf(blocker, tess)).toMatchObject({ following: true, followed_by: true });
    sent();

    expect(await onAccount(tess, "block", blocker)).toMatchObject({
      blocking: true,
      following: false,
      followed_by: false,
    });
    const told = sent();
    expect(typesOf(told)).toEqual(["Undo", "Reject", "Block"]);
    expect(new Set(told.map((message) => message.inboxUrl))).toEqual(new Set([`${actorUri("tess")}/inbox`]));
    const block = told[2]?.activity;
    expect(block).toMatchObject({
      "@context": AS,
      type: "Block",
      actor: blocker.uri,
      object: actorUri("tess"),
      to: [actorUri("tess")],
    });
    expect(String(block?.id)).toContain(`${blocker.uri}#blocks/`);
    // Blocking again tells nothing again.
    await onAccount(tess, "block", blocker);
    expect(sent()).toEqual([]);

    // A follow from the blocked account is turned down and never kept.
    await act("tess", "Follow", "follow-tess-blocker-again", blocker.uri);
    expect(typesOf(sent())).toEqual(["Reject"]);
    expect((await relationOf(blocker, tess))?.followed_by).toBe(false);
    await create("tess", note("tess", 1, mentioning(blocker)));
    expect(await notificationsOf(blocker)).toEqual([]);

    expect(await onAccount(tess, "unblock", blocker)).toMatchObject({ blocking: false });
    expect(sent().map((message) => message.activity)).toMatchObject([
      { type: "Undo", actor: blocker.uri, object: { id: block?.id, type: "Block", object: actorUri("tess") } },
    ]);
    await onAccount(tess, "unblock", blocker);
    expect(sent()).toEqual([]);
  });

  it("takes another server's Block and its Undo", async () => {
    const blocked = await member("blocked");
    const uma = await remoteAccount("uma", blocked);
    await followRemote(blocked, "uma", uma);
    await act("uma", "Follow", "follow-uma-blocked", blocked.uri);
    await create("uma", note("uma", 1));
    const home = "/api/v1/timelines/home";
    expect(await get<Status[]>(home, blocked)).toHaveLength(1);
    expect(await notificationsOf(blocked)).toEqual(["follow:uma:"]);
    sent();

    await act("uma", "Block", "block-uma-blocked", blocked.uri);
    expect(await relationOf(blocked, uma)).toMatchObject({
      blocked_by: true,
      blocking: false,
      following: false,
      followed_by: false,
    });
    expect(await accountOf(blocked)).toMatchObject({ followers_count: 0, following_count: 0 });
    expect(await get<Status[]>(home, blocked)).toEqual([]);
    expect(await codeOf(`/api/v1/accounts/${uma.id}/follow`, blocked)).toBe(403);
    // Only the blocked account is cut off.
    expect((await relationOf(alice, uma))?.blocked_by).toBe(false);
    // Somebody else's Undo takes nothing back.
    addActor(remote, "vic");
    await act("vic", "Undo", "undo-block-by-vic", `${REMOTE}/activities/block-uma-blocked`);
    expect((await relationOf(blocked, uma))?.blocked_by).toBe(true);

    await act("uma", "Undo", "undo-block-uma-blocked", {
      id: `${REMOTE}/activities/block-uma-blocked`,
      type: "Block",
      actor: actorUri("uma"),
      object: blocked.uri,
    });
    expect(await relationOf(blocked, uma)).toMatchObject({ blocked_by: false, following: false });
    expect(await codeOf(`/api/v1/accounts/${uma.id}/follow`, blocked)).toBe(200);
  });
});

describe("what a block rules out, whichever side set it", () => {
  const CUTS = ["none", "blocks", "domain-blocks", "blocked-by"] as const;
  type Cut = (typeof CUTS)[number];
  type Scene = { me: Member; name: string; them: Account; liked: Status; asked: Status; mine: Status };
  type Codes = Record<Cut, number>;

  const choice = (name: string) => ({ type: "Note", name, replies: { type: "Collection", totalItems: 0 } });
  const poll = { options: ["Tea", "Coffee"], expires_in: 600 };
  const everywhere = (code: number): Codes => ({ none: code, blocks: code, "domain-blocks": code, "blocked-by": code });
  // What the account's own block refuses is forbidden; what a block against it hides from it is missing.
  const REFUSED: Codes = { none: 200, blocks: 403, "domain-blocks": 403, "blocked-by": 404 };

  // Each write of the local account that reaches the other one, and the code it answers under each cut.
  const REACHING: { action: string; codes: Codes; request: (scene: Scene) => [path: string, json?: Doc] }[] = [
    {
      action: "follow",
      codes: { ...REFUSED, "blocked-by": 403 },
      request: ({ them }) => [`/api/v1/accounts/${them.id}/follow`],
    },
    { action: "favourite", codes: REFUSED, request: ({ asked }) => [`/api/v1/statuses/${asked.id}/favourite`] },
    { action: "reblog", codes: REFUSED, request: ({ asked }) => [`/api/v1/statuses/${asked.id}/reblog`] },
    { action: "vote", codes: REFUSED, request: ({ asked }) => [`/api/v1/polls/${asked.id}/votes`, { choices: ["0"] }] },
    {
      action: "quote",
      codes: REFUSED,
      request: ({ asked }) => ["/api/v1/statuses", { status: "Quoted", quoted_status_id: asked.id }],
    },
  ];

  // What takes a write back, marks a status for the account alone or lifts the cut stays open to the account, on
  // every status it may still read.
  const READABLE: Codes = { ...everywhere(200), "blocked-by": 404 };
  const OPEN: { action: string; codes: Codes; request: (scene: Scene) => string }[] = [
    { action: "unfavourite", codes: READABLE, request: ({ liked }) => `/api/v1/statuses/${liked.id}/unfavourite` },
    { action: "unreblog", codes: READABLE, request: ({ liked }) => `/api/v1/statuses/${liked.id}/unreblog` },
    { action: "bookmark", codes: READABLE, request: ({ liked }) => `/api/v1/statuses/${liked.id}/bookmark` },
    { action: "unblock", codes: everywhere(200), request: ({ them }) => `/api/v1/accounts/${them.id}/unblock` },
  ];

  const mentionedIn = (status: Status) => status.mentions.map((mention) => mention.id);
  // The inboxes the queued activities of a type go to; the Queue is left empty.
  const inboxesOf = (type: string) =>
    sent()
      .filter((message) => message.activity.type === type)
      .map((message) => message.inboxUrl);

  async function heldBy(who: Member, uri: string): Promise<Status> {
    const path = `/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`;
    const [status] = (await get<{ statuses: Status[] }>(path, who)).statuses;
    expect(status?.uri, uri).toBe(uri);
    return status as Status;
  }

  async function sceneOf(cut: Cut, index: number): Promise<Scene> {
    const name = `foe${index}`;
    const me = await member(`wary${index}`);
    const them = await remoteAccount(name, me);
    const likedNote = note(name, "liked", mentioning(me));
    const askedNote = note(name, "asked", {
      type: "Question",
      oneOf: [choice("Tea"), choice("Coffee")],
      endTime: "2099-01-01T00:00:00Z",
      interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } },
      ...mentioning(me),
    });
    await create(name, likedNote);
    await create(name, askedNote);
    const liked = await heldBy(me, likedNote.id);
    const asked = await heldBy(me, askedNote.id);
    await onStatus(liked, "favourite", me);
    await onStatus(liked, "reblog", me);
    const mine = await publish(me, "Tea or coffee?", { poll });
    if (cut === "blocks") {
      await onAccount(them, "block", me);
    } else if (cut === "domain-blocks") {
      await send("/api/v1/domain_blocks", me, { domain: "remote.example" });
    } else if (cut === "blocked-by") {
      await act(name, "Block", `block-${name}`, me.uri);
    }
    sent();
    return { me, name, them, liked, asked, mine };
  }

  it.each(CUTS.map((cut, index) => [cut, index] as const))(
    "refuses or leaves out each under %s",
    async (cut, index) => {
      const scene = await sceneOf(cut, index);
      const { me, name, them, mine } = scene;
      const open = cut === "none";

      for (const { action, codes, request } of REACHING) {
        const [path, json] = request(scene);
        expect(await codeOf(path, me, json), action).toBe(codes[cut]);
      }

      sent();
      // A block against the account stays untold: its mention stands, as Mastodon's does.
      const named = cut === "none" || cut === "blocked-by" ? [them.id] : [];
      const reached = named.length === 0 ? [] : [`${REMOTE}/inbox`];
      const mentioned = await publish(me, `Tea, @${handle(name)}?`, "public");
      expect(mentionedIn(mentioned), "mention").toEqual(named);
      expect(inboxesOf("Create"), "mention").toEqual(reached);
      const edit = { status: `Coffee, @${handle(name)}?` };
      const edited = await send<Status>(`/api/v1/statuses/${mentioned.id}`, me, edit, "PUT");
      expect(mentionedIn(edited), "mention in an edit").toEqual(named);
      expect(inboxesOf("Update"), "mention in an edit").toEqual(reached);

      await act(name, "Follow", `follow-${name}`, me.uri);
      expect(typesOf(sent()), "inbound Follow").toEqual([open ? "Accept" : "Reject"]);
      expect((await relationOf(me, them))?.followed_by, "inbound Follow").toBe(open);
      await act(name, "Like", `like-${name}`, mine.uri);
      await act(name, "Announce", `announce-${name}`, mine.uri, { to: [PUBLIC], cc: [me.uri] });
      const vote = { type: "Note", name: "Tea", attributedTo: actorUri(name), inReplyTo: mine.uri, to: [me.uri] };
      await create(name, { id: `${REMOTE}/users/${name}/votes/1`, ...vote });
      const counted = open ? 1 : 0;
      expect(await statusOf(mine.id, me), "inbound Like, Announce and vote").toMatchObject({
        favourites_count: counted,
        reblogs_count: counted,
        poll: { votes_count: counted },
      });

      for (const { action, codes, request } of OPEN) {
        expect(await codeOf(request(scene), me), action).toBe(codes[cut]);
      }
    },
  );
});

describe("timed mutes", () => {
  it("hides a muted account's statuses and notifications until the mute is lifted", async () => {
    const [mia, noa, poster] = [await member("mia"), await member("noa"), await member("poster")];
    await onAccount(noa, "follow", mia);
    const original = await publish(poster, "Boosted by the muted #mutetag", "public");
    expect(await codeOf(`/api/v1/accounts/${mia.id}/mute`, mia)).toBe(422);

    expect(await onAccount(noa, "mute", mia)).toMatchObject({
      muting: true,
      muting_notifications: true,
      following: true,
    });
    expect(await relationOf(noa, mia)).toMatchObject({ muting: false, muting_notifications: false });
    expect(await get<MutedAccount[]>("/api/v1/mutes", mia)).toMatchObject([{ id: noa.id, mute_expires_at: null }]);
    expect(await idsOf("/api/v1/mutes", noa)).toEqual([]);

    const watching = await listen(mia, "public:local");
    const loud = await publish(noa, `Noa writes #mutetag to @${mia.username}`, "public");
    const boost = await onStatus(original, "reblog", noa);
    const marker = await publish(poster, "After the muted #mutetag", "public");
    expect(payloadOf<Status>((await watching.take(1))[0]).id).toBe(marker.id);
    watching.ws.close();
    const tagged = "/api/v1/timelines/tag/mutetag";
    expect(await idsOf(tagged, mia)).toEqual([marker.id, original.id]);
    expect(await idsOf(tagged, noa)).toEqual([marker.id, loud.id, original.id]);
    const publicIds = await idsOf("/api/v1/timelines/public?local=true&limit=40", mia);
    expect(publicIds).toContain(marker.id);
    expect(publicIds).not.toContain(loud.id);
    expect(await idsOf("/api/v1/timelines/home", mia)).toEqual([]);
    expect(await notificationsOf(mia)).toEqual([]);
    // The muted account's profile still lists what it wrote.
    expect(await idsOf(`/api/v1/accounts/${noa.id}/statuses`, mia)).toEqual([boost.id, loud.id]);

    // Muted again with its notifications let through.
    expect(await onAccount(noa, "mute", mia, { notifications: false })).toMatchObject({
      muting: true,
      muting_notifications: false,
    });
    const heard = await publish(noa, `@${mia.username} can you hear me`, "public");
    expect(await notificationsOf(mia)).toEqual([`mention:${noa.username}:${heard.id}`]);
    expect(await idsOf("/api/v1/timelines/home", mia)).toEqual([]);

    expect(await onAccount(noa, "unmute", mia)).toMatchObject({ muting: false, muting_notifications: false });
    expect(await idsOf("/api/v1/mutes", mia)).toEqual([]);
    expect(await idsOf("/api/v1/timelines/home", mia)).toEqual([heard.id, boost.id, loud.id]);
    expect(await idsOf(tagged, mia)).toEqual([marker.id, loud.id, original.id]);
  });

  it("stops muting once a timed mute runs out", async () => {
    const [ola, pim] = [await member("ola"), await member("pim")];
    await onAccount(pim, "follow", ola);
    for (const invalid of [-1, 0.5, 1e20, "forever"]) {
      expect(await codeOf(`/api/v1/accounts/${pim.id}/mute`, ola, { duration: invalid })).toBe(422);
    }
    const before = Date.now();
    await onAccount(pim, "mute", ola, { duration: 3600 });
    const [muted] = await get<MutedAccount[]>("/api/v1/mutes", ola);
    const expiry = Date.parse(muted?.mute_expires_at ?? "");
    expect(expiry).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 3_600_000);

    expect(await onAccount(pim, "mute", ola, { duration: 1 })).toMatchObject({ muting: true });
    const during = await publish(pim, `@${ola.username} while muted`, "public");
    expect(await idsOf("/api/v1/timelines/home", ola)).toEqual([]);
    expect(await notificationsOf(ola)).toEqual([]);

    await vi.waitFor(async () => expect((await relationOf(ola, pim))?.muting).toBe(false), {
      timeout: 5000,
      interval: 200,
    });
    expect(await relationOf(ola, pim)).toMatchObject({ muting: false, muting_notifications: false });
    expect(await idsOf("/api/v1/mutes", ola)).toEqual([]);
    const after = await publish(pim, `@${ola.username} after the mute`, "public");
    expect(await idsOf("/api/v1/timelines/home", ola)).toEqual([after.id, during.id]);
    expect(await notificationsOf(ola)).toEqual([`mention:${pim.username}:${after.id}`]);
  });
});

describe("domain blocks", () => {
  it("cuts an account off from a whole server", async () => {
    const [quin, rae] = [await member("quin"), await member("rae")];
    const sol = await remoteAccount("sol", quin);
    await followRemote(quin, "sol", sol);
    await followRemote(rae, "sol", sol);
    await act("sol", "Follow", "follow-sol-quin", quin.uri);
    await create("sol", note("sol", 1, { tag: [{ type: "Hashtag", name: "#domaintag" }] }));
    const tagged = "/api/v1/timelines/tag/domaintag";
    expect(await get<Status[]>(tagged, quin)).toHaveLength(1);
    expect(await notificationsOf(quin)).toEqual(["follow:sol:"]);
    sent();

    for (const domain of ["", "not a domain", "kopje.test", "https://remote.example/path"]) {
      expect(await codeOf("/api/v1/domain_blocks", quin, { domain }), domain).toBe(422);
    }
    expect(await send("/api/v1/domain_blocks", quin, { domain: "Remote.Example" })).toEqual({});
    expect(await send("/api/v1/domain_blocks", quin, { domain: "other.example" })).toEqual({});
    await send("/api/v1/domain_blocks", quin, { domain: "remote.example" });
    expect(await get<string[]>("/api/v1/domain_blocks", quin)).toEqual(["remote.example", "other.example"]);
    expect(await get<string[]>("/api/v1/domain_blocks", rae)).toEqual([]);

    // Both follows with the server's accounts end, and the server is told.
    const told = sent();
    expect(typesOf(told)).toEqual(["Undo", "Reject"]);
    expect(told.every((message) => message.inboxUrl === `${actorUri("sol")}/inbox`)).toBe(true);
    expect(await relationOf(quin, sol)).toMatchObject({
      domain_blocking: true,
      following: false,
      followed_by: false,
      blocking: false,
    });
    expect(await relationOf(rae, sol)).toMatchObject({ domain_blocking: false, following: true });
    expect((await relationOf(quin, rae))?.domain_blocking).toBe(false);

    const tags = [{ type: "Hashtag", name: "#domaintag" }, ...mentioning(quin).tag];
    await create("sol", note("sol", 2, { tag: tags }));
    expect(await get<Status[]>(tagged, quin)).toEqual([]);
    expect(await get<Status[]>(tagged, rae)).toHaveLength(2);
    expect(await notificationsOf(quin)).toEqual([]);
    expect(await codeOf(`/api/v1/accounts/${sol.id}/follow`, quin)).toBe(403);
    await act("sol", "Follow", "follow-sol-quin-again", quin.uri);
    expect(typesOf(sent())).toEqual(["Reject"]);

    // Some clients name the domain of a DELETE in the query.
    const unblock = await call("/api/v1/domain_blocks?domain=remote.example", {
      method: "DELETE",
      headers: bearer(quin),
    });
    expect(unblock.status).toBe(200);
    expect(await unblock.json()).toEqual({});
    expect(await send("/api/v1/domain_blocks", quin, { domain: "other.example" }, "DELETE")).toEqual({});
    expect(await get<string[]>("/api/v1/domain_blocks", quin)).toEqual([]);
    expect(await relationOf(quin, sol)).toMatchObject({ domain_blocking: false, following: false });
    expect(await get<Status[]>(tagged, quin)).toHaveLength(2);

    const reader = bearer({ token: await tokenFor(quin.id, "read") });
    expect((await call("/api/v1/domain_blocks", { json: { domain: "x.example" }, headers: reader })).status).toBe(403);
  });
});

describe("account moves", () => {
  const move = (name: string, id: string, target: string, more: Doc = {}) =>
    act(name, "Move", id, actorUri(name), { target: actorUri(target), ...more });

  it("moves local followers to the new account only when that account confirms the move", async () => {
    const [vera, wim, xan] = [await member("vera"), await member("wim"), await member("xan")];
    const old = await remoteAccount("old", vera);
    const neu = await remoteAccount("neu", xan);
    for (const follower of [vera, wim, xan]) {
      await followRemote(follower, "old", old);
    }
    // Xan wants nothing of the new account.
    await onAccount(neu, "block", xan);
    sent();

    // The new account does not name the old one among its aliases yet.
    await move("old", "move-unconfirmed", "neu");
    expect(sent()).toEqual([]);
    expect((await relationOf(vera, old))?.following).toBe(true);
    expect(await accountOf(old)).not.toHaveProperty("moved");
    // Nor does an account move to itself, or to an account on this server.
    await move("old", "move-to-itself", "old");
    await act("old", "Move", "move-to-local", actorUri("old"), { target: alice.uri });
    expect(sent()).toEqual([]);
    expect(await accountOf(old)).not.toHaveProperty("moved");

    addActor(remote, "neu", { alsoKnownAs: [actorUri("someone-else"), actorUri("old")] });
    await move("old", "move-confirmed", "neu");
    const told = sent();
    expect(told.map((message) => `${String(message.activity.type)} ${message.inboxUrl}`).toSorted()).toEqual([
      `Follow ${actorUri("neu")}/inbox`,
      `Follow ${actorUri("neu")}/inbox`,
      `Undo ${actorUri("old")}/inbox`,
      `Undo ${actorUri("old")}/inbox`,
    ]);
    expect(new Set(told.map((message) => message.senderAccountId))).toEqual(new Set([vera.id, wim.id]));
    for (const follower of [vera, wim]) {
      expect(await relationOf(follower, old), follower.username).toMatchObject({ following: false });
      expect(await relationOf(follower, neu), follower.username).toMatchObject({ following: false, requested: true });
    }
    expect(await relationOf(xan, old)).toMatchObject({ following: true });
    expect(await relationOf(xan, neu)).toMatchObject({ following: false, requested: false, blocking: true });

    const moved = await accountOf(old, vera);
    expect(moved.moved).toMatchObject({ id: neu.id, acct: handle("neu") });
    expect(moved.moved).not.toHaveProperty("moved");
    expect(await accountOf(neu)).not.toHaveProperty("moved");

    // The new account's server accepts, and a redelivered Move changes nothing.
    const follow = told.find((message) => message.senderAccountId === vera.id && message.activity.type === "Follow");
    await act("neu", "Accept", "accept-vera-neu", follow?.activity);
    expect((await relationOf(vera, neu))?.following).toBe(true);
    await move("old", "move-confirmed", "neu");
    expect(sent()).toEqual([]);
  });

  it("reads where an actor says it moved to, and takes the Move's object for the new account", async () => {
    const yan = await member("yan");
    const heir = await remoteAccount("heir", yan, { alsoKnownAs: [actorUri("retired")] });
    const retired = await remoteAccount("retired", yan, { "@context": MASTODON_CONTEXT, movedTo: actorUri("heir") });
    expect(retired.moved).toMatchObject({ id: heir.id, acct: handle("heir") });

    // An actor that names an account CoreStore does not hold shows no `moved`.
    const adrift = await remoteAccount("adrift", yan, { "@context": MASTODON_CONTEXT, movedTo: actorUri("nowhere") });
    expect(adrift).not.toHaveProperty("moved");

    const leaver = await remoteAccount("leaver", yan);
    addActor(remote, "arrival", { alsoKnownAs: [actorUri("leaver")] });
    await followRemote(yan, "leaver", leaver);
    sent();
    await act("leaver", "Move", "move-by-object", actorUri("arrival"));
    expect(typesOf(sent()).toSorted()).toEqual(["Follow", "Undo"]);
    expect((await accountOf(leaver)).moved?.acct).toBe(handle("arrival"));
  });
});

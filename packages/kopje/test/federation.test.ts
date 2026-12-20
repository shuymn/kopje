import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import type { Account, Conversation, Notification, Relationship, Status, StatusEdit } from "../src/mastodon/types";
import {
  actorUri,
  addActor,
  delivered,
  deliverSigned,
  drain,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import {
  AS,
  bearer,
  bootInstance,
  type Doc,
  get,
  idsOf,
  type Member,
  member,
  publish,
  send,
  store,
  teardown,
  tokenFor,
} from "./harness";
import { call, csrfOf, ORIGIN } from "./support";

const NOTE_CONTEXT = [
  AS,
  { toot: "http://joinmastodon.org/ns#", Emoji: "toot:Emoji", Hashtag: "as:Hashtag", sensitive: "as:sensitive" },
];
const SHARED_INBOX = `${REMOTE}/inbox`;

let remote: Remote;
let alice: Member;
let ben: Member;
let lock: Member;
let ritaId: string;
let samId: string;

const codeOf = async (path: string, who?: Member, method = "GET") =>
  (
    await call(path, {
      method,
      ...(method === "GET" ? {} : { json: {} }),
      headers: who === undefined ? {} : bearer(who),
    })
  ).status;
const statusOf = (id: string, who?: Member) => get<Status>(`/api/v1/statuses/${id}`, who);
const notificationsOf = (who: Member, query = "") => get<Notification[]>(`/api/v1/notifications?limit=80${query}`, who);
// The types of the notifications `who` has from the account `acct`, newest first.
const toldBy = async (who: Member, acct: string) =>
  (await notificationsOf(who)).filter((entry) => entry.account.acct === acct).map((entry) => entry.type);

// Every Queue message held since the last call.
const sent = (): DeliveryMessage[] => remote.queued.splice(0);
const inboxesOf = (messages: DeliveryMessage[]) => messages.map((message) => message.inboxUrl).toSorted();

const noteUri = (name: string, n: number | string) => `${REMOTE}/users/${name}/statuses/${n}`;

function note(name: string, n: number | string, more: Doc = {}): Doc & { id: string } {
  return {
    id: noteUri(name, n),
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
  const response = await deliverSigned(remote, name, { "@context": NOTE_CONTEXT, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const create = (name: string, object: Doc & { id: string }, id = `${object.id}/activity`) =>
  inbox(name, { id, type: "Create", object });
const act = (name: string, type: string, id: string, object: unknown, more: Doc = {}) =>
  inbox(name, { id: `${REMOTE}/activities/${id}`, type, object, ...more });

// The status CoreStore holds for a URI, as `who` may read it.
async function byUri(uri: string, who: Member): Promise<Status | undefined> {
  const path = `/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`;
  return (await get<{ statuses: Status[] }>(path, who)).statuses[0];
}

async function remoteFollows(name: string, target: Member, n: number): Promise<void> {
  await act(name, "Follow", `follow-${name}-${n}`, target.uri);
}

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  addActor(remote, "rita");
  addActor(remote, "sam");
  addActor(remote, "solo", { endpoints: {} });
  addActor(remote, "nina", { endpoints: {} });
  alice = await member("alice", { exact: true, profile: { display_name: "Alice" } });
  ben = await member("ben", { exact: true });
  lock = await member("locked", { exact: true, profile: { locked: 1 } });
  for (const name of ["rita", "sam", "solo"]) {
    await remoteFollows(name, alice, 1);
  }
  expect(sent().map((message) => message.activity.type)).toEqual(["Accept", "Accept", "Accept"]);
  ritaId = (await get<Account>("/api/v1/accounts/lookup?acct=rita@remote.example")).id;
  samId = (await get<Account>("/api/v1/accounts/lookup?acct=sam@remote.example")).id;
});

afterAll(teardown);

describe("what a local status tells other servers", () => {
  const audience = [SHARED_INBOX, `${actorUri("nina")}/inbox`, `${actorUri("solo")}/inbox`].toSorted();
  let status: Status;

  it("resolves a mention of an account nobody here has met, and delivers a Create once per server", async () => {
    const mark = remote.requests.length;
    status = await publish(alice, "Hello @nina@remote.example and @ghost@remote.example #outboxtag", "public");
    expect(status.mentions).toMatchObject([{ username: "nina", acct: "nina@remote.example", url: `${REMOTE}/@nina` }]);
    expect(status.content).toContain(`<a href="${REMOTE}/@nina" class="u-url mention">`);
    expect(status.content).toContain("@ghost@remote.example");
    const asked = remote.requests.slice(mark).map((seen) => new URL(seen.url).pathname);
    expect(asked.toSorted()).toEqual(["/.well-known/webfinger", "/.well-known/webfinger", "/users/nina"]);

    const queued = sent();
    expect(inboxesOf(queued)).toEqual(audience);
    for (const message of queued) {
      expect(message).toMatchObject({
        kind: "ap-deliver",
        senderAccountId: alice.id,
        activity: {
          id: `${status.uri}/activity`,
          type: "Create",
          actor: alice.uri,
          to: [PUBLIC],
          cc: [`${alice.uri}/followers`, actorUri("nina")],
          object: {
            id: status.uri,
            type: "Note",
            attributedTo: alice.uri,
            tag: [
              { type: "Mention", href: actorUri("nina"), name: "@nina@remote.example" },
              { type: "Hashtag", href: `${ORIGIN}/tags/outboxtag`, name: "#outboxtag" },
            ],
          },
        },
      });
    }
    remote.queued = queued;
    const from = remote.requests.length;
    expect(await drain(remote)).toEqual({ acked: 3, retried: 0 });
    expect(delivered(remote, from).map((seen) => seen.signedBy)).toEqual([alice.uri, alice.uri, alice.uri]);
  });

  it("asks other servers for five unknown mentions at most, and announces a repeated request once", async () => {
    const handles = [1, 2, 3, 4, 5, 6].map((n) => `@unknown${n}@remote.example`).join(" ");
    const mark = remote.requests.length;
    await publish(ben, handles, "public");
    expect(remote.requests.slice(mark).map((seen) => new URL(seen.url).pathname)).toEqual(
      Array.from({ length: 5 }, () => "/.well-known/webfinger"),
    );
    expect(sent()).toEqual([]);

    const repeat = { json: { status: "Only once", visibility: "public" }, headers: { ...bearer(alice) } };
    const keyed = { ...repeat, headers: { ...repeat.headers, "idempotency-key": "post-once" } };
    const first = await (await call("/api/v1/statuses", keyed)).json<Status>();
    expect(sent()).toHaveLength(2);
    expect((await (await call("/api/v1/statuses", keyed)).json<Status>()).id).toBe(first.id);
    expect(sent()).toEqual([]);
  });

  it("delivers an Update for a new version only, and a Delete with a Tombstone", async () => {
    const path = `/api/v1/statuses/${status.id}`;
    const edited = await send<Status>(path, alice, { status: "Hello again @nina@remote.example" }, "PUT");
    const updates = sent();
    expect(inboxesOf(updates)).toEqual(audience);
    expect(updates[0]?.activity).toMatchObject({
      id: expect.stringContaining(`${status.uri}#updates/`),
      type: "Update",
      actor: alice.uri,
      to: [PUBLIC],
      object: { id: status.uri, type: "Note", content: edited.content, updated: edited.edited_at },
    });
    await send<Status>(path, alice, { status: "Hello again @nina@remote.example", language: "fr" }, "PUT");
    expect(sent()).toEqual([]);

    expect(await codeOf(path, alice, "DELETE")).toBe(200);
    const deletes = sent();
    expect(inboxesOf(deletes)).toEqual(audience);
    expect(deletes[0]?.activity).toEqual({
      "@context": AS,
      id: `${status.uri}#delete`,
      type: "Delete",
      actor: alice.uri,
      to: [PUBLIC],
      object: { id: status.uri, type: "Tombstone" },
    });
  });

  it("delivers a direct status to the mentioned account's own inbox alone", async () => {
    const direct = await publish(alice, "@rita@remote.example for your eyes", "direct");
    const own = `${actorUri("rita")}/inbox`;
    expect(sent()).toMatchObject([
      { inboxUrl: own, activity: { type: "Create", to: [actorUri("rita")], cc: [], object: { id: direct.uri } } },
    ]);
    expect(await codeOf(`/api/v1/statuses/${direct.id}`, alice, "DELETE")).toBe(200);
    expect(sent()).toMatchObject([{ inboxUrl: own, activity: { type: "Delete", to: [actorUri("rita")] } }]);
  });

  it("delivers an Update of the actor when the profile is saved, from the API and from the settings page", async () => {
    const followers = [SHARED_INBOX, `${actorUri("solo")}/inbox`].toSorted();
    await send("/api/v1/accounts/update_credentials", alice, { display_name: "Alice B" }, "PATCH");
    const fromApi = sent();
    expect(inboxesOf(fromApi)).toEqual(followers);
    expect(fromApi[0]).toMatchObject({
      senderAccountId: alice.id,
      activity: {
        type: "Update",
        actor: alice.uri,
        to: [PUBLIC],
        object: { id: alice.uri, type: "Person", name: "Alice B", inbox: `${alice.uri}/inbox` },
      },
    });
    expect(fromApi[0]?.activity.object).not.toHaveProperty("@context");

    const csrf = csrfOf(await (await call("/settings", { jar: alice.jar })).text());
    const saved = await call("/settings/profile", { jar: alice.jar, form: { csrf, display_name: "Alice C" } });
    expect(saved.status).toBe(303);
    const fromPage = sent();
    expect(inboxesOf(fromPage)).toEqual(followers);
    expect(fromPage[0]?.activity).toMatchObject({ type: "Update", object: { name: "Alice C" } });
    expect(fromPage[0]?.activity.id).not.toBe(fromApi[0]?.activity.id);
  });
});

describe("notes from another server", () => {
  const emoji = (name: string, url: string) => ({ type: "Emoji", name, icon: { type: "Image", url } });
  let anchor: Status;

  beforeAll(async () => {
    anchor = await publish(alice, "The anchor of a thread", "public");
    sent();
    expect(await send<Relationship>(`/api/v1/accounts/${ritaId}/follow`, ben)).toMatchObject({ requested: true });
    const [follow] = sent();
    await act("rita", "Accept", "accept-ben", follow?.activity);
    expect((await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${ritaId}`, ben))[0]?.following).toBe(true);
  });

  it("stores a public note sanitized, with its mentions, hashtags, custom emoji and thread", async () => {
    const tagged = note("rita", 1, {
      content: "<p>Hi <span>@alice</span> #InboundTag :blobcat:</p><script>alert(1)</script>",
      summary: "A warning",
      sensitive: true,
      inReplyTo: anchor.uri,
      tag: [
        { type: "Mention", href: alice.uri, name: "@alice@kopje.test" },
        { type: "Mention", href: "https://elsewhere.example/users/stranger", name: "@stranger@elsewhere.example" },
        { type: "Hashtag", href: `${REMOTE}/tags/InboundTag`, name: "#InboundTag" },
        emoji(":blobcat:", `${REMOTE}/emoji/blobcat.png`),
        emoji(":bad code:", `${REMOTE}/emoji/bad.png`),
        emoji(":unsafe:", "javascript:alert(1)"),
      ],
    });
    for (let delivery = 1; delivery <= 2; delivery++) {
      await create("rita", tagged);
    }
    const stored = await byUri(tagged.id, alice);
    expect(stored).toMatchObject({
      uri: tagged.id,
      url: `${REMOTE}/@rita/1`,
      content: "<p>Hi <span>@alice</span> #InboundTag :blobcat:</p>",
      spoiler_text: "A warning",
      sensitive: true,
      visibility: "public",
      created_at: "2026-12-10T00:00:00.000Z",
      in_reply_to_id: anchor.id,
      in_reply_to_account_id: alice.id,
      account: { id: ritaId, acct: "rita@remote.example" },
      mentions: [{ id: alice.id, username: "alice", acct: "alice", url: `${ORIGIN}/@alice` }],
      tags: [{ name: "inboundtag", url: `${ORIGIN}/tags/inboundtag` }],
      emojis: [{ shortcode: "blobcat", url: `${REMOTE}/emoji/blobcat.png`, visible_in_picker: false }],
    });
    const id = stored?.id ?? "";
    expect(await idsOf("/api/v1/timelines/tag/inboundtag")).toEqual([id]);
    expect(await idsOf("/api/v1/timelines/public?remote=true&limit=40")).toContain(id);
    expect(await idsOf("/api/v1/timelines/home?limit=40", ben)).toContain(id);
    expect((await statusOf(anchor.id)).replies_count).toBe(1);
    const context = await get<{ descendants: Status[] }>(`/api/v1/statuses/${anchor.id}/context`);
    expect(context.descendants.map((reply) => reply.id)).toEqual([id]);
    expect(await toldBy(alice, "rita@remote.example")).toEqual(["mention", "follow"]);
    expect(await get<StatusEdit[]>(`/api/v1/statuses/${id}/history`)).toHaveLength(1);

    const reply = await publish(ben, "A reply across servers", "public", { in_reply_to_id: id });
    expect(reply.in_reply_to_account_id).toBe(ritaId);
    expect(sent()).toMatchObject([{ inboxUrl: SHARED_INBOX, activity: { object: { inReplyTo: tagged.id } } }]);
  });

  it("reads an actor's custom emoji", async () => {
    addActor(remote, "emi", {
      "@context": [...NOTE_CONTEXT, "https://w3id.org/security/v1"],
      name: "Emi :blobcat:",
      tag: [emoji(":blobcat:", `${REMOTE}/emoji/blobcat.png`)],
    });
    const found = await get<{ accounts: Account[] }>("/api/v2/search?resolve=true&q=@emi@remote.example", alice);
    expect(found.accounts[0]?.emojis).toMatchObject([
      { shortcode: "blobcat", static_url: `${REMOTE}/emoji/blobcat.png` },
    ]);
  });

  it("reads an audience as unlisted, followers-only or direct, and shows each to those it names", async () => {
    const followers = `${actorUri("rita")}/followers`;
    await create("rita", note("rita", 2, { to: [followers], cc: [PUBLIC] }));
    await create("rita", note("rita", 3, { to: [followers], cc: [], inReplyTo: anchor.uri }));
    const mention = { type: "Mention", href: alice.uri, name: "@alice@kopje.test" };
    await create("rita", note("rita", 4, { to: [alice.uri], cc: [], tag: [mention] }));
    await create("rita", note("rita", 5, { to: [actorUri("sam")], cc: [] }));

    expect(await byUri(noteUri("rita", 2), alice)).toMatchObject({ visibility: "unlisted" });
    const guarded = await byUri(noteUri("rita", 3), ben);
    expect(guarded).toMatchObject({ visibility: "private", in_reply_to_id: anchor.id });
    expect(await byUri(noteUri("rita", 3), alice)).toBeUndefined();
    expect(await codeOf(`/api/v1/statuses/${guarded?.id}`)).toBe(404);
    expect(await idsOf("/api/v1/timelines/home?limit=40", ben)).toContain(guarded?.id);
    expect((await statusOf(anchor.id)).replies_count).toBe(1);

    const direct = await byUri(noteUri("rita", 4), alice);
    expect(direct).toMatchObject({ visibility: "direct", mentions: [{ id: alice.id }] });
    expect(await byUri(noteUri("rita", 4), ben)).toBeUndefined();
    expect(await idsOf("/api/v1/timelines/public?remote=true&limit=40")).not.toContain(direct?.id);
    expect(await idsOf("/api/v1/timelines/home?limit=40", ben)).not.toContain(direct?.id);
    expect(await store().status(noteUri("rita", 5), null, "uri")).toBeNull();
    expect(await store().status(noteUri("rita", 5), ritaId, "uri")).toBeNull();
    expect((await toldBy(alice, "rita@remote.example")).filter((type) => type === "mention")).toHaveLength(2);
  });

  it("stores a note only from its own author on its own origin", async () => {
    await create("sam", note("rita", 6));
    await create("sam", note("sam", 6, { id: "https://other.example/notes/6" }), `${REMOTE}/activities/create-6`);
    await create("sam", note("sam", 7, { attributedTo: actorUri("rita") }));
    for (const uri of [noteUri("rita", 6), "https://other.example/notes/6", noteUri("sam", 7)]) {
      expect(await byUri(uri, alice), uri).toBeUndefined();
    }
  });

  it("keeps a note of an author nobody here follows only when it names or answers something here", async () => {
    await create("sam", note("sam", 11));
    await create("sam", note("sam", 12, { inReplyTo: anchor.uri }));
    const mention = { type: "Mention", href: ben.uri, name: "@ben@kopje.test" };
    await create("sam", note("sam", 13, { tag: [mention] }));
    expect(await byUri(noteUri("sam", 11), alice)).toBeUndefined();
    expect(await byUri(noteUri("sam", 12), alice)).toMatchObject({ in_reply_to_id: anchor.id });
    expect(await byUri(noteUri("sam", 13), alice)).toMatchObject({ mentions: [{ id: ben.id }] });
    expect(await toldBy(ben, "sam@remote.example")).toEqual(["mention"]);
  });

  it("applies a newer Update only, keeps every version, and tells who favourited the note", async () => {
    await create("rita", note("rita", 8, { content: "<p>First words</p>" }));
    const id = (await byUri(noteUri("rita", 8), alice))?.id ?? "";
    await send<Status>(`/api/v1/statuses/${id}/favourite`, alice);
    sent();
    const revised = (updated: string, content: string, tag: Doc[] = []) =>
      note("rita", 8, { content, updated, tag: [...tag] });
    const hashtag = { type: "Hashtag", href: `${REMOTE}/tags/revised`, name: "#revised" };

    await act("sam", "Update", "update-foreign", revised("2026-12-12T00:00:00Z", "<p>Forged</p>"));
    expect((await statusOf(id)).content).toBe("<p>First words</p>");
    for (let delivery = 1; delivery <= 2; delivery++) {
      await act("rita", "Update", "update-1", revised("2026-12-11T00:00:00Z", "<p>Second words</p>", [hashtag]));
    }
    expect(await statusOf(id)).toMatchObject({
      content: "<p>Second words</p>",
      edited_at: "2026-12-11T00:00:00.000Z",
      created_at: "2026-12-10T00:00:00.000Z",
      tags: [{ name: "revised" }],
    });
    await act("rita", "Update", "update-older", revised("2026-12-10T12:00:00Z", "<p>Stale words</p>"));
    expect((await statusOf(id)).content).toBe("<p>Second words</p>");
    expect(await idsOf("/api/v1/timelines/tag/revised")).toEqual([id]);

    const history = await get<StatusEdit[]>(`/api/v1/statuses/${id}/history`);
    expect(history.map((version) => version.content)).toEqual(["<p>First words</p>", "<p>Second words</p>"]);
    const updates = await notificationsOf(alice, "&types[]=update");
    expect(updates).toMatchObject([{ type: "update", account: { id: ritaId }, status: { id } }]);
    await act("rita", "Update", "update-unknown", note("rita", 99, { updated: "2026-12-11T00:00:00Z" }));
    expect(await byUri(noteUri("rita", 99), alice)).toBeUndefined();
  });

  it("deletes a note for its author alone, and lets a tombstone outlast a late or repeated Create", async () => {
    const reply = note("rita", 9, { inReplyTo: anchor.uri });
    await create("rita", reply);
    const id = (await byUri(reply.id, alice))?.id ?? "";
    const replies = (await statusOf(anchor.id)).replies_count;

    await act("sam", "Delete", "delete-foreign", reply.id);
    await act("sam", "Delete", "delete-tombstone-foreign", { id: reply.id, type: "Tombstone" });
    expect(await codeOf(`/api/v1/statuses/${id}`)).toBe(200);
    await act("rita", "Delete", "delete-own", { id: reply.id, type: "Tombstone" });
    expect(await codeOf(`/api/v1/statuses/${id}`)).toBe(404);
    expect((await statusOf(anchor.id)).replies_count).toBe(replies - 1);
    await create("rita", reply, `${reply.id}/activity-again`);
    expect(await byUri(reply.id, alice)).toBeUndefined();

    const early = note("rita", 10);
    await act("rita", "Delete", "delete-early", early.id);
    await create("rita", early);
    expect(await byUri(early.id, alice)).toBeUndefined();
  });
});

describe("a direct status edited to name fewer accounts", () => {
  const personal = (name: string) => `${actorUri(name)}/inbox`;
  const mention = (uri: string, name: string) => ({ type: "Mention", href: uri, name });
  // What `who` was told about one status, newest first.
  const toldOf = async (who: Member, id: string) =>
    (await notificationsOf(who)).filter((entry) => entry.status?.id === id).map((entry) => entry.type);
  const latestOf = async (who: Member, id: string) =>
    (await get<Conversation[]>("/api/v1/conversations", who)).find(
      (conversation) => conversation.last_status?.id === id,
    )?.last_status;

  it("keeps reaching the accounts a local edit took out of its text, and names them nowhere", async () => {
    const direct = await publish(alice, "@ben @rita@remote.example @sam@remote.example among us", "direct");
    const recipients = [personal("rita"), personal("sam")];
    expect(inboxesOf(sent())).toEqual(recipients);
    const path = `/api/v1/statuses/${direct.id}`;

    const edited = await send<Status>(path, alice, { status: "@sam@remote.example among fewer" }, "PUT");
    expect(edited.mentions).toMatchObject([{ id: samId, acct: "sam@remote.example" }]);
    const updates = sent();
    expect(inboxesOf(updates)).toEqual(recipients);
    const named = { to: [actorUri("sam")], cc: [] };
    for (const { activity } of updates) {
      expect(activity).toMatchObject({
        type: "Update",
        ...named,
        object: { id: direct.uri, ...named, tag: [mention(actorUri("sam"), "@sam@remote.example")] },
      });
    }
    expect(await statusOf(direct.id, ben)).toMatchObject({ content: edited.content, mentions: [{ id: samId }] });
    expect(await latestOf(ben, direct.id)).toMatchObject({ content: edited.content });
    expect(await codeOf(path, lock)).toBe(404);
    expect(await toldOf(ben, direct.id)).toEqual(["update", "mention"]);

    const again = await send<Status>(path, alice, { status: "@ben @sam@remote.example among us again" }, "PUT");
    expect(again.mentions.map((mentioned) => mentioned.id).toSorted()).toEqual([ben.id, samId].toSorted());
    expect(inboxesOf(sent())).toEqual(recipients);
    expect(await toldOf(ben, direct.id)).toEqual(["update", "update", "mention"]);

    expect(await codeOf(path, alice, "DELETE")).toBe(200);
    const deletes = sent();
    expect(inboxesOf(deletes)).toEqual(recipients);
    for (const { activity } of deletes) {
      expect(activity).toMatchObject({ type: "Delete", object: { id: direct.uri, type: "Tombstone" } });
      expect((activity.to as string[]).toSorted()).toEqual([actorUri("rita"), actorUri("sam")]);
    }
  });

  it("keeps another server's note with the accounts its Update no longer names", async () => {
    const among = (more: Doc) => note("rita", "among", { cc: [], ...more });
    const everyone = [
      mention(alice.uri, "@alice@kopje.test"),
      mention(ben.uri, "@ben@kopje.test"),
      mention(actorUri("sam"), "@sam@remote.example"),
    ];
    await create("rita", among({ to: [alice.uri, ben.uri, actorUri("sam")], tag: everyone }));
    const id = (await store().status(noteUri("rita", "among"), ben.id, "uri"))?.id ?? "";
    expect((await statusOf(id, ben)).mentions.map((mentioned) => mentioned.id).toSorted()).toEqual(
      [alice.id, ben.id, samId].toSorted(),
    );

    const fewer = { content: "<p>Among fewer</p>", updated: "2026-12-11T00:00:00Z" };
    await act("rita", "Update", "update-among", among({ ...fewer, to: [alice.uri], tag: everyone.slice(0, 1) }));
    const revised = { content: fewer.content, visibility: "direct", mentions: [{ id: alice.id }] };
    expect(await statusOf(id, alice)).toMatchObject(revised);
    expect(await statusOf(id, ben)).toMatchObject(revised);
    expect(await latestOf(ben, id)).toMatchObject({ content: fewer.content });
    expect(await codeOf(`/api/v1/statuses/${id}`, lock)).toBe(404);
    expect(await toldOf(ben, id)).toEqual(["update", "mention"]);

    const back = { content: "<p>Among us again</p>", updated: "2026-12-12T00:00:00Z" };
    await act(
      "rita",
      "Update",
      "update-among-back",
      among({ ...back, to: [alice.uri, ben.uri], tag: everyone.slice(0, 2) }),
    );
    expect((await statusOf(id, ben)).mentions.map((mentioned) => mentioned.id).toSorted()).toEqual(
      [alice.id, ben.id].toSorted(),
    );
    expect(await toldOf(ben, id)).toEqual(["update", "update", "mention"]);
    sent();
  });
});

describe("favourites", () => {
  let local: Status;
  let far: Status;

  beforeAll(async () => {
    local = await publish(ben, "Something to like", "public");
    await create("rita", note("rita", 20));
    far = (await byUri(noteUri("rita", 20), alice)) ?? local;
    sent();
  });

  it("favourites and unfavourites a local status once, however often it is asked", async () => {
    const path = `/api/v1/statuses/${local.id}`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await send<Status>(`${path}/favourite`, alice)).toMatchObject({ favourited: true, favourites_count: 1 });
    }
    expect(await statusOf(local.id, alice)).toMatchObject({ favourited: true, favourites_count: 1 });
    expect(await statusOf(local.id, ben)).toMatchObject({ favourited: false, favourites_count: 1 });
    expect(await statusOf(local.id)).not.toHaveProperty("favourited");
    expect(await idsOf("/api/v1/favourites", alice)).toContain(local.id);
    expect(await idsOf(`${path}/favourited_by`)).toEqual([alice.id]);
    expect(await toldBy(ben, "alice")).toEqual(["favourite"]);
    expect(await send<Status>(`${path}/favourite`, ben)).toMatchObject({ favourited: true, favourites_count: 2 });
    expect(await toldBy(ben, "ben")).toEqual([]);

    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await send<Status>(`${path}/unfavourite`, alice)).toMatchObject({
        favourited: false,
        favourites_count: 1,
      });
    }
    expect(await idsOf("/api/v1/favourites", alice)).not.toContain(local.id);
    expect(await toldBy(ben, "alice")).toEqual([]);
    expect(sent()).toEqual([]);

    const readOnly = bearer({ token: await tokenFor(alice.id, "read") });
    expect((await call(`${path}/favourite`, { json: {}, headers: readOnly })).status).toBe(403);
    expect(await codeOf("/api/v1/statuses/1/favourite", alice, "POST")).toBe(404);
    expect(await codeOf("/api/v1/favourites")).toBe(401);
  });

  it("sends a Like to the author's own inbox, and an Undo naming it", async () => {
    await send<Status>(`/api/v1/statuses/${far.id}/favourite`, alice);
    const [like, ...others] = sent();
    expect(others).toEqual([]);
    expect(like).toMatchObject({
      senderAccountId: alice.id,
      inboxUrl: `${actorUri("rita")}/inbox`,
      activity: { "@context": AS, type: "Like", actor: alice.uri, object: far.uri },
    });
    await send<Status>(`/api/v1/statuses/${far.id}/favourite`, alice);
    expect(sent()).toEqual([]);
    await send<Status>(`/api/v1/statuses/${far.id}/unfavourite`, alice);
    expect(sent()).toMatchObject([
      {
        inboxUrl: `${actorUri("rita")}/inbox`,
        activity: { type: "Undo", actor: alice.uri, object: { id: like?.activity.id, type: "Like", object: far.uri } },
      },
    ]);
  });

  it("pages the favourites by the time of each favourite, with both neighbours in Link", async () => {
    await send<Status>(`/api/v1/statuses/${far.id}/favourite`, alice);
    await send<Status>(`/api/v1/statuses/${local.id}/favourite`, alice);
    sent();
    const first = await call("/api/v1/favourites?limit=1", { headers: bearer(alice) });
    expect((await first.json<Status[]>()).map((status) => status.id)).toEqual([local.id]);
    const next = /<([^>]+)>; rel="next"/.exec(first.headers.get("link") ?? "")?.[1] ?? "";
    expect(new URL(next).searchParams.get("max_id")).not.toBe(local.id);
    const older = await idsOf(next.replace(ORIGIN, ""), alice);
    expect(older[0]).toBe(far.id);
  });

  it("counts another server's Like once, and takes it back on its own Undo only", async () => {
    const mine = await publish(alice, "Like me from afar", "public");
    sent();
    const like = (id: string) => ({ id: `${REMOTE}/activities/${id}`, type: "Like", actor: actorUri("rita") });
    for (const id of ["like-1", "like-1", "like-2"]) {
      await act("rita", "Like", id, mine.uri, { content: "⭐", _misskey_reaction: "⭐" });
      expect((await statusOf(mine.id)).favourites_count).toBe(1);
    }
    const favouriters = await get<Account[]>(`/api/v1/statuses/${mine.id}/favourited_by`);
    expect(favouriters.map((account) => account.acct)).toEqual(["rita@remote.example"]);
    const told = await notificationsOf(alice, "&types[]=favourite");
    expect(told).toMatchObject([{ type: "favourite", account: { id: ritaId }, status: { id: mine.id } }]);

    await act("sam", "Undo", "undo-like-foreign", { ...like("like-1"), object: mine.uri });
    await act("rita", "Undo", "undo-like-unknown", { ...like("like-2"), object: mine.uri });
    expect((await statusOf(mine.id)).favourites_count).toBe(1);
    for (let delivery = 1; delivery <= 2; delivery++) {
      await act("rita", "Undo", "undo-like-own", { ...like("like-1"), object: mine.uri });
      expect((await statusOf(mine.id)).favourites_count).toBe(0);
    }
    expect(await notificationsOf(alice, "&types[]=favourite")).toEqual([]);

    const hidden = await publish(lock, "Not for strangers", "private");
    await act("rita", "Like", "like-hidden", hidden.uri);
    expect((await statusOf(hidden.id, lock)).favourites_count).toBe(0);
  });
});

describe("boosts", () => {
  let far: Status;
  let mine: Status;

  beforeAll(async () => {
    await create("rita", note("rita", 30));
    far = (await byUri(noteUri("rita", 30), alice)) as Status;
    mine = await publish(alice, "Boost me", "public");
    sent();
  });

  // An account's boosts are kept only while somebody here follows it.
  async function followSam(): Promise<void> {
    await send<Relationship>(`/api/v1/accounts/${samId}/follow`, ben);
    await act("sam", "Accept", "accept-ben-sam", sent()[0]?.activity);
  }

  it("boosts a remote status once, announces it to followers and its author, and shows it on timelines", async () => {
    const boost = await send<Status>(`/api/v1/statuses/${far.id}/reblog`, alice);
    expect(boost).toMatchObject({
      content: "",
      spoiler_text: "",
      visibility: "public",
      reblogged: true,
      account: { id: alice.id },
      reblog: { id: far.id, content: far.content, reblogged: true, reblogs_count: 1 },
    });
    expect(boost.id).not.toBe(far.id);
    const queued = sent();
    expect(inboxesOf(queued)).toEqual([SHARED_INBOX, `${actorUri("solo")}/inbox`].toSorted());
    expect(queued[0]?.activity).toMatchObject({
      "@context": AS,
      id: boost.uri,
      type: "Announce",
      actor: alice.uri,
      to: [PUBLIC],
      cc: [`${alice.uri}/followers`, actorUri("rita")],
      object: far.uri,
    });
    expect((await send<Status>(`/api/v1/statuses/${boost.id}/reblog`, alice)).id).toBe(boost.id);
    expect(sent()).toEqual([]);

    expect(await idsOf("/api/v1/timelines/home?limit=40", alice)).toContain(boost.id);
    expect(await idsOf("/api/v1/timelines/home?limit=40&exclude_reblogs=true", alice)).not.toContain(boost.id);
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses?limit=40`)).toContain(boost.id);
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses?limit=40&exclude_reblogs=1`)).not.toContain(boost.id);
    expect(await idsOf("/api/v1/timelines/public?limit=40")).not.toContain(boost.id);
    expect(await idsOf(`/api/v1/statuses/${far.id}/reblogged_by`)).toEqual([alice.id]);
    expect(await idsOf(`/api/v1/statuses/${boost.id}/reblogged_by`)).toEqual([alice.id]);
    expect(await send<Status>(`/api/v1/statuses/${boost.id}/favourite`, ben)).toMatchObject({ id: far.id });
    sent();

    const outbox = await call("/ap/users/alice/outbox?page=true", {
      headers: { accept: "application/activity+json" },
    });
    const items = (await outbox.json<{ orderedItems: Doc[] }>()).orderedItems;
    expect(items[0]).toMatchObject({ id: boost.uri, type: "Announce", actor: alice.uri, object: far.uri });
    expect(items[1]).toMatchObject({ type: "Create", object: { id: mine.uri } });
    expect(
      (await call(`/ap/users/alice/statuses/${boost.id}`, { headers: { accept: "application/activity+json" } })).status,
    ).toBe(404);

    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await send<Status>(`/api/v1/statuses/${far.id}/unreblog`, alice)).toMatchObject({
        id: far.id,
        reblogged: false,
        reblogs_count: 0,
      });
    }
    const undone = sent();
    expect(inboxesOf(undone)).toEqual([SHARED_INBOX, `${actorUri("solo")}/inbox`].toSorted());
    expect(undone[0]?.activity).toMatchObject({
      type: "Undo",
      actor: alice.uri,
      object: { id: boost.uri, type: "Announce", object: far.uri },
    });
    expect(await codeOf(`/api/v1/statuses/${boost.id}`, alice)).toBe(404);
  });

  it("takes the visibility asked for, tells a local author, and takes a deleted boost back", async () => {
    const boost = await send<Status>(`/api/v1/statuses/${far.id}/reblog`, alice, { visibility: "unlisted" });
    expect(boost.visibility).toBe("unlisted");
    expect(sent()[0]?.activity).toMatchObject({ to: [`${alice.uri}/followers`], cc: [PUBLIC, actorUri("rita")] });
    expect(await codeOf(`/api/v1/statuses/${boost.id}`, alice, "DELETE")).toBe(200);
    expect(sent()[0]?.activity).toMatchObject({ type: "Undo", object: { id: boost.uri, type: "Announce" } });
    expect((await statusOf(far.id)).reblogs_count).toBe(0);

    const before = (await get<Account>(`/api/v1/accounts/${ben.id}`)).statuses_count;
    const local = await send<Status>(`/api/v1/statuses/${mine.id}/reblog`, ben);
    expect(local).toMatchObject({ reblog: { id: mine.id, reblogs_count: 1 }, account: { id: ben.id } });
    expect((await get<Account>(`/api/v1/accounts/${ben.id}`)).statuses_count).toBe(before + 1);
    expect(await toldBy(alice, "ben")).toEqual(["reblog"]);
    expect(await send<Status>(`/api/v1/statuses/${mine.id}/unreblog`, ben)).toMatchObject({ reblogs_count: 0 });
    expect((await get<Account>(`/api/v1/accounts/${ben.id}`)).statuses_count).toBe(before);
    expect(await toldBy(alice, "ben")).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it("refuses a boost of a direct status and of another account's followers-only one", async () => {
    await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, ben);
    const guarded = await publish(alice, "For my followers", "private");
    const direct = await publish(alice, "@ben between us", "direct");
    sent();
    expect(await codeOf(`/api/v1/statuses/${guarded.id}/reblog`, ben, "POST")).toBe(403);
    expect(await codeOf(`/api/v1/statuses/${direct.id}/reblog`, ben, "POST")).toBe(403);
    expect(await codeOf(`/api/v1/statuses/${direct.id}/reblog`, alice, "POST")).toBe(403);
    expect(await codeOf(`/api/v1/statuses/${guarded.id}/reblog`, lock, "POST")).toBe(404);
    expect(await codeOf(`/api/v1/statuses/${guarded.id}/reblogged_by`)).toBe(404);

    const own = await send<Status>(`/api/v1/statuses/${guarded.id}/reblog`, alice, { visibility: "public" });
    expect(own).toMatchObject({ visibility: "private", reblog: { id: guarded.id } });
    expect(sent()).toEqual([]);
    expect(await idsOf("/api/v1/timelines/home?limit=40", ben)).toContain(own.id);
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses?limit=40`)).not.toContain(own.id);
  });

  it("counts another server's Announce once, fetches a status it does not hold, and undoes it", async () => {
    const announce = (id: string, object: string, more: Doc = {}) =>
      act("sam", "Announce", id, object, { to: [PUBLIC], cc: [`${actorUri("sam")}/followers`], ...more });
    for (let delivery = 1; delivery <= 2; delivery++) {
      await announce("announce-1", mine.uri);
      expect((await statusOf(mine.id)).reblogs_count).toBe(1);
    }
    await announce("announce-1b", mine.uri);
    expect((await statusOf(mine.id)).reblogs_count).toBe(1);
    expect(await idsOf(`/api/v1/statuses/${mine.id}/reblogged_by`)).toEqual([samId]);
    expect(await toldBy(alice, "sam@remote.example")).toEqual(["reblog", "follow"]);

    const unseen = note("rita", 31, { "@context": NOTE_CONTEXT });
    remote.documents.set(unseen.id, unseen);
    await announce("announce-unfollowed", far.uri);
    expect((await statusOf(far.id)).reblogs_count).toBe(0);
    await followSam();
    const mark = remote.requests.length;
    await announce("announce-2", unseen.id);
    const fetched = remote.requests.slice(mark).filter((seen) => seen.method === "GET");
    expect(fetched.map((seen) => [seen.url, seen.signedBy])).toEqual([
      [unseen.id, `${ORIGIN}/ap/actor`],
      [actorUri("rita"), `${ORIGIN}/ap/actor`],
    ]);
    const boostsOfSam = async () =>
      (await get<Status[]>(`/api/v1/accounts/${samId}/statuses`)).filter((status) => status.reblog !== null);
    const boosted = await boostsOfSam();
    expect(boosted.map((status) => status.reblog?.uri)).toEqual([unseen.id, mine.uri]);
    expect(boosted[0]).toMatchObject({ uri: `${REMOTE}/activities/announce-2`, visibility: "public", content: "" });

    const hidden = note("rita", 32, { "@context": NOTE_CONTEXT, to: [`${actorUri("rita")}/followers`], cc: [] });
    remote.documents.set(hidden.id, hidden);
    await announce("announce-3", hidden.id);
    await announce("announce-4", far.uri, { to: [`${actorUri("sam")}/followers`], cc: [] });
    expect(await boostsOfSam()).toHaveLength(2);
    expect((await statusOf(far.id)).reblogs_count).toBe(0);

    const undo = (name: string, id: string) =>
      act(name, "Undo", `undo-${name}-${id}`, {
        id: `${REMOTE}/activities/${id}`,
        type: "Announce",
        object: unseen.id,
      });
    await undo("rita", "announce-2");
    expect(await boostsOfSam()).toHaveLength(2);
    await undo("sam", "announce-2");
    expect((await boostsOfSam()).map((status) => status.reblog?.uri)).toEqual([mine.uri]);
    expect((await byUri(unseen.id, alice))?.reblogs_count).toBe(0);
  });
});

describe("notifications", () => {
  it("tells of a follow request while it waits, and of the follow once it is accepted", async () => {
    await remoteFollows("rita", lock, 2);
    await remoteFollows("rita", lock, 2);
    await remoteFollows("sam", lock, 2);
    expect(await toldBy(lock, "rita@remote.example")).toEqual(["follow_request"]);
    expect(await toldBy(lock, "sam@remote.example")).toEqual(["follow_request"]);
    await send<Relationship>(`/api/v1/follow_requests/${ritaId}/authorize`, lock);
    await send<Relationship>(`/api/v1/follow_requests/${samId}/reject`, lock);
    expect(await toldBy(lock, "rita@remote.example")).toEqual(["follow"]);
    expect(await toldBy(lock, "sam@remote.example")).toEqual([]);
    sent();

    await send<Relationship>(`/api/v1/accounts/${lock.id}/follow`, ben);
    expect(await toldBy(lock, "ben")).toEqual(["follow_request"]);
    await send<Relationship>(`/api/v1/accounts/${lock.id}/unfollow`, ben);
    expect(await toldBy(lock, "ben")).toEqual([]);
    expect(await toldBy(alice, "ben")).toContain("follow");
    const follows = await notificationsOf(alice, "&types[]=follow");
    expect(follows.map((entry) => entry.account.acct).toSorted()).toEqual(
      ["ben", "rita@remote.example", "sam@remote.example", "solo@remote.example"].toSorted(),
    );
  });

  it("tells a mentioned local account once, and of the edit of a status that mentioned it", async () => {
    const hello = await publish(ben, "@alice hello there", "public");
    expect(await notificationsOf(alice, `&types[]=mention&account_id=${ben.id}`)).toMatchObject([
      { type: "mention", account: { id: ben.id }, status: { id: hello.id, mentions: [{ id: alice.id }] } },
    ]);
    await send<Status>(`/api/v1/statuses/${hello.id}`, ben, { status: "@alice hello again @locked" }, "PUT");
    expect(await toldBy(alice, "ben")).toEqual(["update", "mention", "follow"]);
    expect(await toldBy(lock, "ben")).toEqual(["mention"]);
    expect(await toldBy(ben, "ben")).toEqual([]);
    sent();
  });

  it("filters by type and account, pages with Link, and keeps each account's own", async () => {
    const all = await notificationsOf(alice);
    const types = new Set(all.map((entry) => entry.type));
    expect([...types].toSorted()).toEqual(["follow", "mention", "reblog", "update"]);
    expect(all.map((entry) => entry.id)).toEqual(
      all
        .map((entry) => entry.id)
        .toSorted()
        .toReversed(),
    );
    for (const entry of all) {
      expect(entry.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(entry.status === undefined).toBe(entry.type === "follow");
    }
    const only = await notificationsOf(alice, "&types[]=mention&types[]=update");
    expect(new Set(only.map((entry) => entry.type))).toEqual(new Set(["mention", "update"]));
    expect((await notificationsOf(alice, "&types=reblog")).map((entry) => entry.type)).toEqual(["reblog"]);
    const without = await notificationsOf(alice, "&exclude_types[]=follow&exclude_types[]=mention");
    expect(new Set(without.map((entry) => entry.type))).toEqual(new Set(["reblog", "update"]));
    const fromRita = await notificationsOf(alice, `&account_id=${ritaId}`);
    expect(fromRita.length).toBeGreaterThan(1);
    expect(fromRita.every((entry) => entry.account.id === ritaId)).toBe(true);

    const first = await call("/api/v1/notifications?limit=2", { headers: bearer(alice) });
    const page = await first.json<Notification[]>();
    expect(page.map((entry) => entry.id)).toEqual(all.slice(0, 2).map((entry) => entry.id));
    const link = first.headers.get("link") ?? "";
    expect(link).toContain(`<${ORIGIN}/api/v1/notifications?limit=2&max_id=${page[1]?.id}>; rel="next"`);
    expect(link).toContain(`<${ORIGIN}/api/v1/notifications?limit=2&min_id=${page[0]?.id}>; rel="prev"`);
    const next = await idsOf(`/api/v1/notifications?limit=2&max_id=${page[1]?.id}`, alice);
    expect(next).toEqual(all.slice(2, 4).map((entry) => entry.id));
    expect(await idsOf(`/api/v1/notifications?limit=2&min_id=${all[2]?.id}`, alice)).toEqual(
      all.slice(0, 2).map((entry) => entry.id),
    );
    expect(await idsOf(`/api/v1/notifications?since_id=${all[1]?.id}`, alice)).toEqual([all[0]?.id]);
    expect(await codeOf("/api/v1/notifications")).toBe(401);
  });

  it("reads, dismisses and clears the account's own notifications only", async () => {
    const [newest, second] = await notificationsOf(alice);
    const path = `/api/v1/notifications/${newest?.id}`;
    expect(await get<Notification>(path, alice)).toEqual(newest);
    expect(await codeOf(path, ben)).toBe(404);
    expect(await codeOf(`${path}/dismiss`, ben, "POST")).toBe(404);
    expect(await send(`${path}/dismiss`, alice)).toEqual({});
    expect(await codeOf(path, alice)).toBe(404);
    expect(await codeOf(`${path}/dismiss`, alice, "POST")).toBe(404);
    expect((await notificationsOf(alice))[0]?.id).toBe(second?.id);

    const others = (await notificationsOf(lock)).length;
    expect(others).toBeGreaterThan(0);
    expect(await send("/api/v1/notifications/clear", alice)).toEqual({});
    expect(await notificationsOf(alice)).toEqual([]);
    expect(await notificationsOf(lock)).toHaveLength(others);
    const readOnly = bearer({ token: await tokenFor(lock.id, "read") });
    expect((await call("/api/v1/notifications/clear", { json: {}, headers: readOnly })).status).toBe(403);
  });
});

describe("the web pages", () => {
  it("lists who boosted and who favourited a status, and shows a boost on the booster's profile", async () => {
    const shown = await publish(alice, "Seen by many", "public");
    await act("rita", "Like", "like-web", shown.uri);
    await act("sam", "Announce", "announce-web", shown.uri, { to: [PUBLIC] });
    await send<Status>(`/api/v1/statuses/${shown.id}/favourite`, ben);
    await create("rita", note("rita", 40, { content: "<p>Worth passing on</p>" }));
    const far = (await byUri(noteUri("rita", 40), alice)) as Status;
    const boost = await send<Status>(`/api/v1/statuses/${far.id}/reblog`, alice);
    sent();

    const page = `/@alice/${shown.id}`;
    const favourites = await (await call(`${page}/favourites`)).text();
    expect(favourites).toContain("@rita@remote.example");
    expect(favourites).toContain("@ben@kopje.test");
    expect(favourites).not.toContain("@sam@remote.example");
    expect(favourites).not.toContain("No favourites yet.");
    const older = await (await call(`${page}/favourites?max_id=${ritaId}`)).text();
    expect(older).toContain("@ben@kopje.test");
    expect(older).not.toContain("@rita@remote.example");
    const newer = await (await call(`${page}/favourites?min_id=${ben.id}`)).text();
    expect(newer).toContain("@rita@remote.example");
    expect(newer).not.toContain("@ben@kopje.test");

    const reblogs = await (await call(`${page}/reblogs`)).text();
    expect(reblogs).toContain("@sam@remote.example");
    expect(reblogs).not.toContain("@rita@remote.example");
    expect((await call(`/@ben/${shown.id}/reblogs`)).status).toBe(404);

    const profile = await (await call("/@alice")).text();
    expect(profile).toContain("Worth passing on");
    expect(profile).toContain(" boosted");
    expect(profile).toContain("@rita@remote.example");
    expect((await call(`/@alice/${boost.id}`)).status).toBe(404);
  });
});

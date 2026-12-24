import { CryptographicKey } from "@fedify/vocab";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { instanceLoader } from "../src/federation/loader";
import { keyOwner } from "../src/federation/remote";
import { isPushMessage } from "../src/mastodon/push-delivery";
import type { Account, CredentialAccount, Notification, Relationship, Status } from "../src/mastodon/types";
import { PACKAGE_VERSION } from "../src/platform/package-version";
import { bytesToBase64, exportPublicKeyPem, generateRsaKeyPair } from "../src/security/key-wrap";
import { returnPath } from "../src/web/session";
import {
  actorUri,
  addActor,
  addStrayKey,
  delivered,
  deliverSigned,
  drain,
  getSigned,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import {
  bearer,
  bootInstance,
  type Doc,
  get,
  legacyPem,
  listen,
  type Member,
  member,
  publish,
  RFC7468_PEM,
  send,
  type Socket,
  store,
  teardown,
  tokenFor,
} from "./harness";
import { assertStoreInvariants } from "./invariants";
import { call, csrfOf, ORIGIN } from "./support";

let remote: Remote;
let alice: Member;
let lock: Member;
let dana: Member;
let erin: Member;
let bobId: string;
let carolId: string;

const AP = { accept: "application/activity+json" };

const ap = async (path: string): Promise<Doc> => (await call(path, { headers: AP })).json<Doc>();
const pemAt = async (path: string) => ((await ap(path)).publicKey as { publicKeyPem: string }).publicKeyPem;
const statusOf = async (path: string, who?: Member) =>
  (await call(path, who === undefined ? {} : { headers: bearer(who) })).status;
const relationship = async (who: Member, id: string) =>
  (await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${id}`, who))[0];
const credentials = (who: Member) => get<CredentialAccount>("/api/v1/accounts/verify_credentials", who);
const resolve = (query: string, who: Member) =>
  get<{ accounts: Account[]; statuses: Status[]; hashtags: unknown[] }>(
    `/api/v2/search?resolve=true&q=${encodeURIComponent(query)}`,
    who,
  );
const followActivity = (id: string, follower: string, target: string) => ({
  id,
  type: "Follow",
  actor: follower,
  object: target,
});

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  addActor(remote, "bob");
  addActor(remote, "carol", { manuallyApprovesFollowers: true });
  const site = JSON.stringify([{ name: "Site", value: "https://alice.example/", verified_at: null }]);
  alice = await member("alice", { exact: true, profile: { display_name: "Alice", fields_json: site } });
  lock = await member("locked", { exact: true, profile: { locked: 1, hide_collections: 1 } });
  dana = await member("dana", { exact: true });
  erin = await member("erin", { exact: true });
});

afterAll(teardown);

describe("discovery", () => {
  it("answers WebFinger for a local account's address and URLs", async () => {
    const links = [
      { rel: "http://webfinger.net/rel/profile-page", type: "text/html", href: `${ORIGIN}/@alice` },
      { rel: "self", type: "application/activity+json", href: alice.uri },
    ];
    for (const resource of ["acct:alice@kopje.test", "acct:ALICE@KOPJE.test", alice.uri, `${ORIGIN}/@alice`]) {
      const response = await call(`/.well-known/webfinger?resource=${encodeURIComponent(resource)}`);
      expect(response.headers.get("content-type")).toContain("application/jrd+json");
      const jrd = await response.json<{ subject: string; links: unknown[] }>();
      expect(jrd.subject).toBe("acct:alice@kopje.test");
      expect(jrd.links).toEqual(expect.arrayContaining(links));
    }
    for (const resource of ["acct:nobody@kopje.test", "acct:alice@other.example", `${REMOTE}/@alice`]) {
      expect(await statusOf(`/.well-known/webfinger?resource=${encodeURIComponent(resource)}`)).toBe(404);
    }
    expect(await statusOf("/.well-known/webfinger?resource=")).toBe(400);
    expect(await statusOf("/.well-known/webfinger")).toBe(400);
    const instance = await call(`/.well-known/webfinger?resource=${encodeURIComponent("acct:kopje.test@kopje.test")}`);
    expect((await instance.json<{ links: unknown[] }>()).links).toContainEqual({
      rel: "self",
      type: "application/activity+json",
      href: `${ORIGIN}/ap/actor`,
    });
  });

  it("serves host-meta and NodeInfo 2.1 with the local counts", async () => {
    const hostMeta = await call("/.well-known/host-meta");
    expect(hostMeta.headers.get("content-type")).toContain("application/xrd+xml");
    expect(await hostMeta.text()).toContain(
      `<Link rel="lrdd" template="${ORIGIN}/.well-known/webfinger?resource={uri}"/>`,
    );
    const wellKnown = await get<{ links: { rel: string; href: string }[] }>("/.well-known/nodeinfo");
    expect(wellKnown.links).toEqual([
      { rel: "http://nodeinfo.diaspora.software/ns/schema/2.1", href: `${ORIGIN}/nodeinfo/2.1` },
    ]);
    const state = await store().instance();
    expect(await get("/nodeinfo/2.1")).toMatchObject({
      version: "2.1",
      software: { name: "kopje", version: expect.stringMatching(/^\d+\.\d+\.\d+/) },
      protocols: ["activitypub"],
      openRegistrations: false,
      usage: { users: { total: state.members.length }, localPosts: state.statuses },
    });
  });
});

describe("ActivityPub documents", () => {
  let listed: Status;
  let unlisted: Status;
  let hidden: Status;

  it("serves the instance actor and a local account's actor, also at its profile URL", async () => {
    const application = await call("/ap/actor", { headers: AP });
    expect(application.headers.get("content-type")).toContain("application/activity+json");
    expect(await application.json()).toMatchObject({
      id: `${ORIGIN}/ap/actor`,
      type: "Application",
      inbox: `${ORIGIN}/ap/inbox`,
      publicKey: {
        id: `${ORIGIN}/ap/actor#main-key`,
        owner: `${ORIGIN}/ap/actor`,
        publicKeyPem: expect.stringMatching(RFC7468_PEM),
      },
    });
    const person = {
      id: alice.uri,
      type: "Person",
      preferredUsername: "alice",
      name: "Alice",
      url: `${ORIGIN}/@alice`,
      inbox: `${alice.uri}/inbox`,
      outbox: `${alice.uri}/outbox`,
      followers: `${alice.uri}/followers`,
      following: `${alice.uri}/following`,
      endpoints: { sharedInbox: `${ORIGIN}/ap/inbox` },
      manuallyApprovesFollowers: false,
      discoverable: true,
      indexable: true,
      publicKey: { id: `${alice.uri}#main-key`, owner: alice.uri, publicKeyPem: expect.stringMatching(RFC7468_PEM) },
      attachment: [
        {
          type: "PropertyValue",
          name: "Site",
          value:
            '<a href="https://alice.example/" rel="me nofollow noopener" target="_blank">https://alice.example/</a>',
        },
      ],
    };
    expect(await ap("/ap/users/alice")).toMatchObject(person);
    expect(await ap("/@alice")).toMatchObject(person);
    expect(await ap("/ap/users/locked")).toMatchObject({ manuallyApprovesFollowers: true });
    expect((await call("/@alice")).headers.get("content-type")).toContain("text/html");
    expect(await statusOf("/ap/users/nobody")).toBe(404);
  });

  it("serves public and unlisted notes, the outbox and the replies, and hides a private note", async () => {
    listed = await publish(alice, "Hello fediverse #fediverse", "public");
    unlisted = await publish(alice, "Quietly", "unlisted");
    hidden = await publish(alice, "Followers only", "private");
    const reply = await publish(dana, "A reply", "public", { in_reply_to_id: listed.id });

    const note = {
      id: listed.uri,
      type: "Note",
      attributedTo: alice.uri,
      content: listed.content,
      url: listed.url,
      to: [PUBLIC],
      cc: [`${alice.uri}/followers`],
      tag: [{ type: "Hashtag", href: `${ORIGIN}/tags/fediverse`, name: "#fediverse" }],
      replies: `${listed.uri}/replies`,
    };
    expect(await ap(`/ap/users/alice/statuses/${listed.id}`)).toMatchObject(note);
    expect(await ap(`/@alice/${listed.id}`)).toMatchObject(note);
    expect(await ap(`/ap/users/alice/statuses/${unlisted.id}`)).toMatchObject({
      to: [`${alice.uri}/followers`],
      cc: [PUBLIC],
    });
    expect((await call(`/ap/users/alice/statuses/${hidden.id}`, { headers: AP })).status).toBe(404);
    expect((await call(`/ap/users/dana/statuses/${listed.id}`, { headers: AP })).status).toBe(404);

    expect(await ap("/ap/users/alice/outbox")).toMatchObject({
      id: `${alice.uri}/outbox`,
      type: "OrderedCollection",
      totalItems: 3,
      first: `${alice.uri}/outbox?page=true`,
    });
    const page = await ap("/ap/users/alice/outbox?page=true");
    expect(page).toMatchObject({ type: "OrderedCollectionPage", partOf: `${alice.uri}/outbox` });
    const items = page.orderedItems as { type: string; object: { id: string } }[];
    expect(items.map((item) => [item.type, item.object.id])).toEqual([
      ["Create", unlisted.uri],
      ["Create", listed.uri],
    ]);

    expect(await ap(`/ap/users/alice/statuses/${listed.id}/replies`)).toMatchObject({
      id: `${listed.uri}/replies`,
      type: "Collection",
      first: { items: [reply.uri] },
    });
  });

  it("counts followers and following, and lists them unless the account hides its lists", async () => {
    expect(await ap("/ap/users/alice/followers")).toMatchObject({
      type: "OrderedCollection",
      totalItems: 0,
      first: `${alice.uri}/followers?page=true`,
    });
    expect(await ap("/ap/users/alice/following?page=true")).toMatchObject({
      type: "OrderedCollectionPage",
      orderedItems: [],
    });
    const hiding = await ap("/ap/users/locked/followers?page=true");
    expect(hiding).toMatchObject({ type: "OrderedCollection", totalItems: 0 });
    expect(hiding).not.toHaveProperty("first");
    expect(hiding).not.toHaveProperty("orderedItems");
  });
});

describe("remote lookup", () => {
  it("resolves a handle through WebFinger and a GET the instance actor signs", async () => {
    const mark = remote.requests.length;
    const found = await resolve("@bob@remote.example", alice);
    expect(found.accounts).toHaveLength(1);
    expect(found.accounts[0]).toMatchObject({
      username: "bob",
      acct: "bob@remote.example",
      display_name: "Remote bob",
      note: "<p>About bob</p>",
      uri: actorUri("bob"),
      url: `${REMOTE}/@bob`,
    });
    bobId = found.accounts[0]?.id ?? "";
    const fetched = remote.requests.slice(mark);
    expect(fetched.map((seen) => new URL(seen.url).pathname)).toEqual(["/.well-known/webfinger", "/users/bob"]);
    expect(fetched.map((seen) => seen.signedBy)).toEqual([null, `${ORIGIN}/ap/actor`]);

    expect((await resolve(actorUri("bob"), alice)).accounts.map((account) => account.id)).toEqual([bobId]);
    expect((await get<Account>("/api/v1/accounts/lookup?acct=bob@remote.example")).id).toBe(bobId);
    const cached = await get<{ accounts: Account[] }>("/api/v2/search?q=bob@remote.example&type=accounts");
    expect(cached.accounts.map((account) => account.id)).toEqual([bobId]);
    expect((await get<{ accounts: Account[] }>("/api/v1/search?q=bob&type=statuses")).accounts).toEqual([]);
    expect(await statusOf("/api/v2/search?q=bob&resolve=true")).toBe(401);
    carolId = (await resolve("carol@remote.example", alice)).accounts[0]?.id ?? "";
    expect(carolId).not.toBe("");
  });

  it("resolves a public note with its author and sanitizes it, and no other kind of note", async () => {
    const note = (id: string, more: Doc = {}) => {
      remote.documents.set(id, {
        "@context": "https://www.w3.org/ns/activitystreams",
        id,
        type: "Note",
        attributedTo: actorUri("bob"),
        content: "<p>Hi from afar</p><script>alert(1)</script>",
        published: "2026-12-01T00:00:00Z",
        url: `${REMOTE}/@bob/1`,
        to: [PUBLIC],
        cc: [`${actorUri("bob")}/followers`],
        ...more,
      });
      return id;
    };
    const found = await resolve(note(`${REMOTE}/users/bob/statuses/1`), alice);
    expect(found.accounts).toEqual([]);
    expect(found.statuses).toHaveLength(1);
    expect(found.statuses[0]).toMatchObject({
      uri: `${REMOTE}/users/bob/statuses/1`,
      url: `${REMOTE}/@bob/1`,
      content: "<p>Hi from afar</p>",
      visibility: "public",
      created_at: "2026-12-01T00:00:00.000Z",
      account: { id: bobId },
    });
    expect(await statusOf(`/api/v1/statuses/${found.statuses[0]?.id}`)).toBe(200);

    const private_ = note(`${REMOTE}/users/bob/statuses/2`, { to: [`${actorUri("bob")}/followers`], cc: [] });
    const foreign = note(`${REMOTE}/users/bob/statuses/3`, { attributedTo: "https://other.example/users/eve" });
    const misplaced = note(`${REMOTE}/users/bob/statuses/4`, { id: "https://other.example/notes/4" });
    for (const url of [private_, foreign, misplaced]) {
      expect((await resolve(url, alice)).statuses).toEqual([]);
    }
  });

  it("never fetches a private, local or non-HTTPS address", async () => {
    const mark = remote.requests.length;
    for (const query of [
      "https://localhost/users/a",
      "https://127.0.0.1/users/a",
      "https://[::1]/users/a",
      "https://10.0.0.1/users/a",
      "https://intranet/users/a",
      "http://remote.example/users/bob",
      "https://remote.example:8443/users/bob",
      "https://user:secret@remote.example/users/bob",
      "@a@localhost",
      "@a@127.0.0.1",
      "@alice@kopje.test",
      `${ORIGIN}/ap/users/nobody`,
    ]) {
      const found = await resolve(query, alice);
      expect(found.statuses, query).toEqual([]);
      expect(
        found.accounts.filter((account) => account.acct.includes("@")),
        query,
      ).toEqual([]);
    }
    expect(remote.requests.slice(mark)).toEqual([]);
  });
});

describe("following a remote account", () => {
  let followUri: string;

  it("queues a signed Follow, retries a failing inbox, and refuses a follow of oneself", async () => {
    expect(await send<Relationship>(`/api/v1/accounts/${bobId}/follow`, alice)).toMatchObject({
      id: bobId,
      following: false,
      requested: true,
    });
    expect(remote.queued).toHaveLength(1);
    const [message] = remote.queued;
    expect(message).toMatchObject({
      kind: "ap-deliver",
      senderAccountId: alice.id,
      inboxUrl: `${actorUri("bob")}/inbox`,
      activity: { type: "Follow", actor: alice.uri, object: actorUri("bob") },
    });
    followUri = String(message?.activity.id);

    const mark = remote.requests.length;
    for (const [status, outcome] of [
      [503, { acked: 0, retried: 1 }],
      [429, { acked: 0, retried: 1 }],
      [410, { acked: 1, retried: 0 }],
      [202, { acked: 1, retried: 0 }],
    ] as const) {
      remote.inboxStatus = status;
      remote.queued = message === undefined ? [] : [message];
      expect(await drain(remote), String(status)).toEqual(outcome);
    }
    expect(delivered(remote, mark)).toHaveLength(4);
    expect(delivered(remote, mark)[3]).toMatchObject({
      inbox: `${actorUri("bob")}/inbox`,
      signedBy: alice.uri,
      activity: { id: followUri, type: "Follow" },
    });

    expect((await call(`/api/v1/accounts/${alice.id}/follow`, { json: {}, headers: bearer(alice) })).status).toBe(422);
    expect((await call("/api/v1/accounts/1/follow", { json: {}, headers: bearer(alice) })).status).toBe(404);
    const readOnly = bearer({ token: await tokenFor(alice.id, "read") });
    expect((await call(`/api/v1/accounts/${bobId}/follow`, { json: {}, headers: readOnly })).status).toBe(403);
    expect(remote.queued).toEqual([]);
  });

  it("follows once the current Follow is accepted by its target, and not by a stale or foreign Accept", async () => {
    const follow = followActivity(followUri, alice.uri, actorUri("bob"));
    const stale = followActivity(`${alice.uri}#follows/1`, alice.uri, actorUri("bob"));
    const accept = (id: string, object: Doc) => ({ id: `${REMOTE}/accepts/${id}`, type: "Accept", object });
    expect((await deliverSigned(remote, "bob", accept("stale", stale))).status).toBe(202);
    expect((await deliverSigned(remote, "carol", accept("foreign", follow))).status).toBe(202);
    expect(await relationship(alice, bobId)).toMatchObject({ following: false, requested: true });
    expect((await credentials(alice)).following_count).toBe(0);

    for (let delivery = 1; delivery <= 2; delivery++) {
      expect((await deliverSigned(remote, "bob", accept("current", follow))).status).toBe(202);
      expect(await relationship(alice, bobId)).toMatchObject({ following: true, requested: false });
      expect((await credentials(alice)).following_count).toBe(1);
    }
    const following = await get<Account[]>(`/api/v1/accounts/${alice.id}/following`);
    expect(following.map((account) => account.id)).toEqual([bobId]);
    expect(await ap("/ap/users/alice/following?page=true")).toMatchObject({ orderedItems: [actorUri("bob")] });
    expect(await send<Relationship>(`/api/v1/accounts/${bobId}/follow`, alice)).toMatchObject({ following: true });
    expect(remote.queued).toEqual([]);
  });

  it("drops a request its target rejects, and sends Undo with the Follow's id when unfollowing", async () => {
    expect(await send<Relationship>(`/api/v1/accounts/${carolId}/follow`, alice)).toMatchObject({ requested: true });
    const requested = remote.queued.splice(0)[0]?.activity ?? {};
    const reject = { id: `${REMOTE}/rejects/1`, type: "Reject", object: requested };
    expect((await deliverSigned(remote, "carol", reject)).status).toBe(202);
    expect(await relationship(alice, carolId)).toMatchObject({ following: false, requested: false });

    expect(await send<Relationship>(`/api/v1/accounts/${bobId}/unfollow`, alice)).toMatchObject({ following: false });
    expect(remote.queued.splice(0)).toMatchObject([
      {
        inboxUrl: `${actorUri("bob")}/inbox`,
        activity: { type: "Undo", actor: alice.uri, object: { id: followUri, type: "Follow" } },
      },
    ]);
    expect((await credentials(alice)).following_count).toBe(0);
    const late = { id: `${REMOTE}/accepts/late`, type: "Accept", object: { id: followUri, type: "Follow" } };
    expect((await deliverSigned(remote, "bob", late)).status).toBe(202);
    expect(await relationship(alice, bobId)).toMatchObject({ following: false, requested: false });
  });
});

describe("followers-only statuses and the home timeline", () => {
  it("shows a private status and the home timeline to accepted followers only", async () => {
    const secret = await publish(alice, "For my followers", "private");
    const direct = await publish(alice, "Only for me", "direct");
    const guarded = await publish(lock, "Behind the lock", "private");
    const readable = (who: Member, id: string) =>
      Promise.all(["", "/context", "/history"].map((part) => statusOf(`/api/v1/statuses/${id}${part}`, who)));
    const idsOf = async (path: string, who: Member) => (await get<Status[]>(path, who)).map((status) => status.id);

    expect(await readable(dana, secret.id)).toEqual([404, 404, 404]);
    expect(await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, dana)).toMatchObject({ following: true });
    expect(await send<Relationship>(`/api/v1/accounts/${lock.id}/follow`, dana)).toMatchObject({
      following: false,
      requested: true,
    });
    expect(remote.queued).toEqual([]);

    expect(await readable(dana, secret.id)).toEqual([200, 200, 200]);
    expect(await readable(erin, secret.id)).toEqual([404, 404, 404]);
    expect(await readable(dana, direct.id)).toEqual([404, 404, 404]);
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses`, dana)).toContain(secret.id);
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses`, erin)).not.toContain(secret.id);

    const home = await idsOf("/api/v1/timelines/home?limit=40", dana);
    expect(home).toContain(secret.id);
    expect(home).not.toContain(direct.id);
    expect(home).not.toContain(guarded.id);
    expect(await idsOf("/api/v1/timelines/home?limit=40", erin)).toEqual([]);

    expect(await readable(dana, guarded.id)).toEqual([404, 404, 404]);
    expect((await credentials(lock)).source.follow_requests_count).toBe(1);
    const requests = await get<Account[]>("/api/v1/follow_requests", lock);
    expect(requests.map((account) => account.id)).toEqual([dana.id]);
    expect(await send<Relationship>(`/api/v1/follow_requests/${dana.id}/authorize`, lock)).toMatchObject({
      followed_by: true,
      requested_by: false,
    });
    expect(await readable(dana, guarded.id)).toEqual([200, 200, 200]);
    expect(await idsOf("/api/v1/timelines/home?limit=40", dana)).toContain(guarded.id);
    expect((await credentials(lock)).source.follow_requests_count).toBe(0);
    expect((await credentials(dana)).following_count).toBe(2);
    expect(await get<Account[]>(`/api/v1/accounts/${lock.id}/followers`, dana)).toEqual([]);
    const own = await get<Account[]>(`/api/v1/accounts/${lock.id}/followers`, lock);
    expect(own.map((account) => account.id)).toEqual([dana.id]);
  });
});

describe("being followed from another server", () => {
  const follows = (id: number) => `${REMOTE}/follows/${id}`;
  const sendFollow = (name: string, id: number, target: Member) =>
    deliverSigned(
      remote,
      name,
      { id: follows(id), type: "Follow", object: target.uri },
      `/ap/users/${target.username}/inbox`,
    );

  it("accepts a Follow of an open account, answering a redelivery again without counting it twice", async () => {
    for (let delivery = 1; delivery <= 2; delivery++) {
      expect((await sendFollow("bob", 1, alice)).status).toBe(202);
      expect(remote.queued).toMatchObject([
        {
          kind: "ap-deliver",
          senderAccountId: alice.id,
          inboxUrl: `${actorUri("bob")}/inbox`,
          activity: { type: "Accept", actor: alice.uri, object: { id: follows(1), type: "Follow" } },
        },
      ]);
      const mark = remote.requests.length;
      expect(await drain(remote)).toEqual({ acked: 1, retried: 0 });
      expect(delivered(remote, mark)).toMatchObject([{ signedBy: alice.uri, activity: { type: "Accept" } }]);
      expect(remote.requests.slice(mark).every((seen) => seen.userAgent === `Kopje/${PACKAGE_VERSION}`)).toBe(true);
      expect((await credentials(alice)).followers_count).toBe(2);
    }
    expect(await relationship(alice, bobId)).toMatchObject({ followed_by: true, following: false });
    const followers = await get<Account[]>(`/api/v1/accounts/${alice.id}/followers`);
    expect(followers.map((account) => account.acct).toSorted()).toEqual(["bob@remote.example", "dana"]);
    const page = await ap("/ap/users/alice/followers?page=true");
    expect((page.orderedItems as string[]).toSorted()).toEqual([dana.uri, actorUri("bob")].toSorted());
  });

  it("serves and sends 64-character public keys from rows that hold them on a single line", async () => {
    const accountPem = await pemAt("/ap/users/alice");
    const instancePem = await pemAt("/ap/actor");
    expect(legacyPem(accountPem)).not.toMatch(RFC7468_PEM);
    await runInDurableObject(store(), (_, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE accounts SET public_key_pem = ? WHERE id = ?", legacyPem(accountPem), alice.id);
      sql.exec("UPDATE instance_config SET instance_pubkey_pem = ?", legacyPem(instancePem));
    });
    expect((await store().account("username", "alice"))?.public_key_pem).toBe(legacyPem(accountPem));
    expect((await store().instance()).config.instance_pubkey_pem).toBe(legacyPem(instancePem));

    expect(await pemAt("/ap/users/alice")).toBe(accountPem);
    expect(await pemAt("/@alice")).toBe(accountPem);
    expect(await pemAt("/ap/actor")).toBe(instancePem);

    await send<CredentialAccount>("/api/v1/accounts/update_credentials", alice, { note: "Keys as before" }, "PATCH");
    const csrf = csrfOf(await (await call("/settings", { jar: alice.jar })).text());
    const saved = await call("/settings/profile", { jar: alice.jar, form: { csrf, display_name: "Alice A" } });
    expect(saved.status).toBe(303);
    const update = {
      type: "Update",
      actor: alice.uri,
      object: { id: alice.uri, type: "Person", publicKey: { publicKeyPem: accountPem } },
    };
    remote.queued = remote.queued.filter((message) => message.kind === "ap-deliver");
    expect(remote.queued).toMatchObject([{ activity: update }, { activity: update }]);
    const mark = remote.requests.length;
    expect(await drain(remote)).toEqual({ acked: 2, retried: 0 });
    expect(delivered(remote, mark).map((sent) => sent.signedBy)).toEqual([alice.uri, alice.uri]);

    addActor(remote, "sven");
    expect((await resolve("@sven@remote.example", alice)).accounts).toHaveLength(1);
    expect(remote.requests.at(-1)).toMatchObject({ url: actorUri("sven"), signedBy: `${ORIGIN}/ap/actor` });
  });

  it("holds a Follow of a locked account until its owner authorizes or rejects it", async () => {
    expect((await sendFollow("bob", 2, lock)).status).toBe(202);
    expect((await sendFollow("carol", 3, lock)).status).toBe(202);
    expect(remote.queued).toEqual([]);
    expect((await credentials(lock)).source.follow_requests_count).toBe(2);
    const requests = await get<Account[]>("/api/v1/follow_requests", lock);
    expect(requests.map((account) => account.id).toSorted()).toEqual([bobId, carolId].toSorted());
    expect(await relationship(lock, bobId)).toMatchObject({ followed_by: false, requested_by: true });

    expect(await send<Relationship>(`/api/v1/follow_requests/${bobId}/authorize`, lock)).toMatchObject({
      followed_by: true,
    });
    expect(await send<Relationship>(`/api/v1/follow_requests/${carolId}/reject`, lock)).toMatchObject({
      followed_by: false,
      requested_by: false,
    });
    expect(remote.queued.splice(0)).toMatchObject([
      { inboxUrl: `${actorUri("bob")}/inbox`, activity: { type: "Accept", object: { id: follows(2) } } },
      { inboxUrl: `${actorUri("carol")}/inbox`, activity: { type: "Reject", object: { id: follows(3) } } },
    ]);
    for (const answer of ["authorize", "reject"]) {
      const again = await call(`/api/v1/follow_requests/${carolId}/${answer}`, { json: {}, headers: bearer(lock) });
      expect(again.status).toBe(404);
    }
    expect((await credentials(lock)).followers_count).toBe(2);
    expect((await credentials(lock)).source.follow_requests_count).toBe(0);
  });

  it("serves a private note to a signed GET of a follower, whose own actor names the signing key", async () => {
    const guarded = await publish(lock, "For the followers of the lock", "private");
    expect(remote.queued.splice(0)).toMatchObject([
      {
        senderAccountId: lock.id,
        inboxUrl: `${REMOTE}/inbox`,
        activity: { type: "Create", to: [`${lock.uri}/followers`], object: { id: guarded.uri } },
      },
    ]);
    const path = `/ap/users/locked/statuses/${guarded.id}`;
    expect((await call(path, { headers: AP })).status).toBe(404);
    expect((await getSigned(remote, "carol", path)).status).toBe(404);
    expect((await getSigned(remote, "bob", path, await addStrayKey(remote, "bob"))).status).toBe(404);
    const served = await getSigned(remote, "bob", path);
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({
      id: guarded.uri,
      type: "Note",
      to: [`${lock.uri}/followers`],
      cc: [],
    });
    expect((await getSigned(remote, "bob", `/@locked/${guarded.id}`)).status).toBe(200);
  });

  it("ends a follow on its follower's Undo only", async () => {
    const undo = (id: string, follow: number, target: Member) => ({
      id: `${REMOTE}/undos/${id}`,
      type: "Undo",
      object: followActivity(follows(follow), actorUri("bob"), target.uri),
    });
    expect((await deliverSigned(remote, "carol", undo("foreign", 1, alice))).status).toBe(202);
    expect((await credentials(alice)).followers_count).toBe(2);
    for (let delivery = 1; delivery <= 2; delivery++) {
      expect((await deliverSigned(remote, "bob", undo("own", 1, alice))).status).toBe(202);
      expect((await credentials(alice)).followers_count).toBe(1);
    }
    expect(await relationship(alice, bobId)).toMatchObject({ followed_by: false });
  });

  it("refuses an unsigned, forged or misattributed activity, and one that is too large", async () => {
    const follow = { id: follows(9), type: "Follow", object: erin.uri };
    const unsigned = await call("/ap/inbox", {
      json: { ...follow, actor: actorUri("bob") },
      headers: { "content-type": "application/activity+json" },
    });
    expect(unsigned.status).toBe(401);
    const unsignedLegacy = await call("/inbox", {
      json: { ...follow, actor: actorUri("bob") },
      headers: { "content-type": "application/activity+json" },
    });
    expect(unsignedLegacy.status).toBe(401);
    const other = await generateRsaKeyPair();
    expect((await deliverSigned(remote, "bob", follow, "/ap/inbox", { privateKey: other.privateKey })).status).toBe(
      401,
    );
    const asBob = { keyId: `${actorUri("carol")}#main-key` };
    expect((await deliverSigned(remote, "bob", follow, "/ap/inbox", asBob)).status).toBe(403);
    const stray = await addStrayKey(remote, "bob");
    expect((await deliverSigned(remote, "bob", follow, "/ap/inbox", stray)).status).toBe(401);
    const keyOf = (id: string, owner: string) =>
      new CryptographicKey({ id: new URL(id), owner: new URL(actorUri(owner)), publicKey: other.publicKey });
    const loader = instanceLoader(env);
    expect(await keyOwner(env, keyOf(stray.keyId, "bob"), loader)).toBeNull();
    expect(await keyOwner(env, keyOf(`${actorUri("carol")}#main-key`, "bob"), loader)).toBeNull();
    expect(await keyOwner(env, keyOf(`${actorUri("bob")}#main-key`, "bob"), loader)).toMatchObject({
      uri: actorUri("bob"),
      account: { id: bobId },
    });
    const elsewhere = { ...follow, id: "https://other.example/follows/9" };
    expect((await deliverSigned(remote, "bob", elsewhere)).status).toBe(403);
    const huge = { ...follow, content: "x".repeat(300 * 1024) };
    expect((await deliverSigned(remote, "bob", huge)).status).toBe(413);
    expect((await deliverSigned(remote, "bob", follow, "/ap/users/nobody/inbox")).status).toBe(404);
    expect((await credentials(erin)).followers_count).toBe(0);
    expect(remote.queued).toEqual([]);
  });

  it("accepts a multi-key actor signing with its secondary listed key", async () => {
    const firstKey = await generateRsaKeyPair();
    const secondKey = await generateRsaKeyPair();
    const multiUri = actorUri("multi");
    addActor(remote, "multi", {
      publicKey: [
        { id: `${multiUri}#first-key`, owner: multiUri, publicKeyPem: await exportPublicKeyPem(firstKey.publicKey) },
        { id: `${multiUri}#second-key`, owner: multiUri, publicKeyPem: await exportPublicKeyPem(secondKey.publicKey) },
      ],
    });
    const response = await deliverSigned(
      remote,
      "multi",
      { id: `${REMOTE}/follows/multi-1`, type: "Follow", object: erin.uri },
      "/inbox",
      { keyId: `${multiUri}#second-key`, privateKey: secondKey.privateKey },
    );
    expect(response.status).toBe(202);
    expect(remote.requests.at(-1)?.userAgent).toBe(`Kopje/${PACKAGE_VERSION}`);
    expect((await credentials(erin)).followers_count).toBe(1);
    expect(remote.queued.splice(0)).toMatchObject([
      { senderAccountId: erin.id, inboxUrl: `${multiUri}/inbox`, activity: { type: "Accept" } },
    ]);
  });

  it("updates a cached actor from its own Update, sanitized", async () => {
    const renamed = {
      ...addActor(remote, "bob"),
      name: "Bob Renamed",
      summary: "<p>New words</p><script>x()</script>",
    };
    const update = (id: string) => ({ id: `${REMOTE}/updates/${id}`, type: "Update", object: renamed });
    expect((await deliverSigned(remote, "carol", update("foreign"))).status).toBe(202);
    expect((await get<Account>(`/api/v1/accounts/${bobId}`)).display_name).toBe("Remote bob");
    expect((await deliverSigned(remote, "bob", update("own"))).status).toBe(202);
    expect(await get<Account>(`/api/v1/accounts/${bobId}`)).toMatchObject({
      display_name: "Bob Renamed",
      note: "<p>New words</p>",
    });
  });

  it("forgets a deleted actor for good: its follows end and nothing brings it back", async () => {
    const remove = (name: string, id = name) => ({
      id: `${REMOTE}/deletes/${id}`,
      type: "Delete",
      object: actorUri(name),
    });
    expect((await deliverSigned(remote, "carol", remove("bob", "foreign"))).status).toBe(202);
    expect(await statusOf(`/api/v1/accounts/${bobId}`)).toBe(200);
    expect((await credentials(lock)).followers_count).toBe(2);

    expect((await deliverSigned(remote, "bob", remove("bob"))).status).toBe(202);
    expect(await statusOf(`/api/v1/accounts/${bobId}`)).toBe(404);
    expect(await statusOf("/api/v1/accounts/lookup?acct=bob@remote.example")).toBe(404);
    expect((await credentials(lock)).followers_count).toBe(1);

    expect((await resolve("@bob@remote.example", alice)).accounts).toEqual([]);
    expect((await resolve(`${REMOTE}/users/bob/statuses/1`, alice)).statuses).toEqual([]);
    expect((await sendFollow("bob", 10, alice)).status).toBe(202);
    expect((await credentials(alice)).followers_count).toBe(1);
    expect(remote.queued).toEqual([]);

    const ghost = await deliverSigned(remote, "ghost", remove("ghost"));
    expect(ghost.status).toBe(202);
    await assertStoreInvariants();
  });
});

describe("a Follow another server sends again under a new id", () => {
  const follows = (id: number) => `${REMOTE}/follows/again-${id}`;
  let pushEnv: Env;
  let ruthId: string;

  const sendFollow = (id: number, target: Member) =>
    deliverSigned(remote, "ruth", { id: follows(id), type: "Follow", object: target.uri }, "/ap/inbox", {
      env: pushEnv,
    });
  const sendUndo = (id: number, target: Member) =>
    deliverSigned(remote, "ruth", {
      id: `${follows(id)}/undo`,
      type: "Undo",
      object: followActivity(follows(id), actorUri("ruth"), target.uri),
    });
  const queued = () => {
    const messages = remote.queued.splice(0);
    return {
      sent: messages.filter((message) => !isPushMessage(message)).map((message) => message.activity),
      pushes: (messages as unknown[]).filter(isPushMessage).map((message) => message.content),
    };
  };
  const toldTo = async (who: Member) =>
    (await get<Notification[]>("/api/v1/notifications", who)).map(({ id, type, created_at }) => ({
      id,
      type,
      created_at,
    }));
  const notificationIn = (frames: { event?: string; payload?: string }[]) =>
    frames.map((frame) => [frame.event, (JSON.parse(frame.payload ?? "{}") as Notification).id]);
  const followRow = (target: Member) =>
    runInDurableObject(store(), (_, state) =>
      state.storage.sql
        .exec<{ follow_uri: string; state: string; created_at: number; updated_at: number }>(
          "SELECT follow_uri, state, created_at, updated_at FROM follows WHERE follower_id = ? AND target_id = ?",
          ruthId,
          target.id,
        )
        .one(),
    );

  // A local account with a Web Push subscription and a socket on its notifications.
  async function watched(name: string, locked: 0 | 1): Promise<{ who: Member; socket: Socket }> {
    const who = await member(name, { exact: true, scopes: "read write follow push", profile: { locked } });
    const device = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const point = new Uint8Array((await crypto.subtle.exportKey("raw", device.publicKey)) as ArrayBuffer);
    const keys = { p256dh: bytesToBase64(point), auth: bytesToBase64(crypto.getRandomValues(new Uint8Array(16))) };
    const json = {
      subscription: { endpoint: "https://push.example/devices/phone", keys },
      data: { alerts: { follow: true, follow_request: true } },
    };
    const subscribed = await call("/api/v1/push/subscription", { env: pushEnv, headers: bearer(who), json });
    expect(subscribed.status).toBe(200);
    return { who, socket: await listen(who, "user:notification") };
  }

  // Frames reach a socket in order, so the refusal of a stream that does not exist is all it holds only when no
  // event was sent before it.
  async function heardNothing(socket: Socket): Promise<void> {
    socket.ws.send(JSON.stringify({ type: "subscribe", stream: "no-such-stream" }));
    expect(await socket.take(1)).toEqual([{ error: "Unknown stream type", status: 400 }]);
  }

  beforeAll(async () => {
    const vapid = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ])) as CryptoKeyPair;
    const { kty, crv, x, y, d } = (await crypto.subtle.exportKey("jwk", vapid.privateKey)) as JsonWebKey;
    pushEnv = { ...env, VAPID_JWK: JSON.stringify({ kty, crv, x, y, d }) };
    addActor(remote, "ruth");
    ruthId = (await resolve("@ruth@remote.example", alice)).accounts[0]?.id ?? "";
    expect(ruthId).not.toBe("");
  });

  it("answers an accepted follower's new Follow, and tells the open account of the follow once", async () => {
    const { who: fay, socket } = await watched("fay", 0);
    expect((await sendFollow(1, fay)).status).toBe(202);
    const first = queued();
    expect(first.sent).toMatchObject([{ type: "Accept", object: { id: follows(1), type: "Follow" } }]);
    const told = await toldTo(fay);
    expect(told).toMatchObject([{ type: "follow" }]);
    expect(first.pushes).toMatchObject([{ notification_id: told[0]?.id, notification_type: "follow" }]);
    expect(notificationIn(await socket.take(1))).toEqual([["notification", told[0]?.id]]);
    const before = await followRow(fay);
    expect(before).toMatchObject({ follow_uri: follows(1), state: "accepted" });

    expect((await sendFollow(2, fay)).status).toBe(202);
    expect(queued()).toMatchObject({
      sent: [{ type: "Accept", actor: fay.uri, object: { id: follows(2), type: "Follow" } }],
      pushes: [],
    });
    await heardNothing(socket);
    expect(await toldTo(fay)).toEqual(told);
    expect((await credentials(fay)).followers_count).toBe(1);
    const after = await followRow(fay);
    expect(after).toMatchObject({ follow_uri: follows(2), state: "accepted", created_at: before.created_at });
    expect(after.updated_at).toBeGreaterThan(before.updated_at);

    expect((await sendUndo(1, fay)).status).toBe(202);
    expect((await credentials(fay)).followers_count).toBe(1);
    expect(await relationship(fay, ruthId)).toMatchObject({ followed_by: true });
    expect(await toldTo(fay)).toEqual(told);
    expect((await sendUndo(2, fay)).status).toBe(202);
    expect((await credentials(fay)).followers_count).toBe(0);
    expect(await relationship(fay, ruthId)).toMatchObject({ followed_by: false });
    expect(await toldTo(fay)).toEqual([]);
    expect(remote.queued).toEqual([]);
    socket.ws.close();
  });

  it("keeps a locked account's request as it was told, and answers the Follow sent last once authorized", async () => {
    const { who: gus, socket } = await watched("gus", 1);
    expect((await sendFollow(3, gus)).status).toBe(202);
    const requested = await toldTo(gus);
    expect(requested).toMatchObject([{ type: "follow_request" }]);
    expect(queued()).toMatchObject({
      sent: [],
      pushes: [{ notification_id: requested[0]?.id, notification_type: "follow_request" }],
    });
    expect(notificationIn(await socket.take(1))).toEqual([["notification", requested[0]?.id]]);
    const before = await followRow(gus);
    expect(before).toMatchObject({ follow_uri: follows(3), state: "pending" });

    expect((await sendFollow(4, gus)).status).toBe(202);
    expect(queued()).toEqual({ sent: [], pushes: [] });
    await heardNothing(socket);
    expect(await toldTo(gus)).toEqual(requested);
    expect((await credentials(gus)).source.follow_requests_count).toBe(1);
    const after = await followRow(gus);
    expect(after).toMatchObject({ follow_uri: follows(4), state: "pending", created_at: before.created_at });
    expect(after.updated_at).toBeGreaterThan(before.updated_at);

    expect(await send<Relationship>(`/api/v1/follow_requests/${ruthId}/authorize`, gus)).toMatchObject({
      followed_by: true,
      requested_by: false,
    });
    expect(queued()).toMatchObject({
      sent: [{ type: "Accept", actor: gus.uri, object: { id: follows(4), type: "Follow" } }],
      pushes: [],
    });
    const followed = await toldTo(gus);
    expect(followed).toMatchObject([{ type: "follow" }]);
    expect(followed[0]?.id).not.toBe(requested[0]?.id);
    expect(notificationIn(await socket.take(1))).toEqual([["notification", followed[0]?.id]]);
    expect((await credentials(gus)).followers_count).toBe(1);
    socket.ws.close();
  });
});

describe("the web pages", () => {
  it("lists followers and following, and neither for an account that hides its lists", async () => {
    const followers = await call("/@alice/followers");
    expect(followers.headers.get("cache-control")).toBe("public, max-age=60");
    const list = await followers.text();
    expect(list).toContain("@dana@kopje.test");
    expect(list).not.toContain("No followers yet.");
    expect(await (await call(`/@alice/followers?max_id=${dana.id}`)).text()).not.toContain("@dana@kopje.test");
    const following = await (await call("/@dana/following")).text();
    expect(following).toContain("@alice@kopje.test");
    expect(following).toContain("@locked@kopje.test");
    expect(await (await call("/@locked/followers")).text()).not.toContain("@dana@kopje.test");
  });

  it("sends an anonymous browser to sign in and back, and guards its forms with the CSRF token", async () => {
    const target = actorUri("carol");
    const anonymous = await call(`/authorize_interaction?uri=${encodeURIComponent(target)}`);
    expect(anonymous.status).toBe(302);
    const back = `/authorize_interaction?uri=https%3A//remote.example/users/carol`;
    expect(anonymous.headers.get("location")).toBe(`/login?return=${encodeURIComponent(back)}`);
    expect(returnPath(back)).toBe(back);
    expect(new URL(back, ORIGIN).searchParams.get("uri")).toBe(target);
    const posted = await call("/authorize_interaction", { form: { uri: target } });
    expect(posted.headers.get("location")).toBe(`/login?return=${encodeURIComponent(back)}`);

    const form = await call(back, { jar: erin.jar });
    expect(form.status).toBe(200);
    expect(form.headers.get("cache-control")).toBe("no-store");
    expect(await form.text()).toContain(`value="${target}"`);
    for (const path of ["/authorize_interaction", "/authorize_interaction/follow"]) {
      const forged = await call(path, { jar: erin.jar, form: { uri: target, account_id: carolId, csrf: "forged" } });
      expect(forged.status).toBe(403);
      const crossSite = await call(path, { jar: erin.jar, form: { uri: target }, origin: "https://evil.example" });
      expect(crossSite.status).toBe(403);
    }
    expect(remote.queued).toEqual([]);
  });

  it("looks a target up and follows it for the signed-in account", async () => {
    const csrf = csrfOf(await (await call("/authorize_interaction", { jar: erin.jar })).text());
    const lookUp = (uri: string) => call("/authorize_interaction", { jar: erin.jar, form: { uri, csrf } });
    const missing = await lookUp("@nobody@remote.example");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Nothing that can be followed was found at this address.");

    const found = await lookUp("@carol@remote.example");
    expect(found.status).toBe(200);
    const result = await found.text();
    expect(result).toContain("@carol@remote.example");
    expect(result).toContain('action="/authorize_interaction/follow"');
    expect(result).toContain(`name="account_id" value="${carolId}"`);

    const follow = (accountId: string) =>
      call("/authorize_interaction/follow", { jar: erin.jar, form: { account_id: accountId, uri: "", csrf } });
    const requested = await follow(carolId);
    expect(requested.status).toBe(200);
    expect(await requested.text()).toContain("A follow request has been sent to");
    expect(remote.queued.splice(0)).toMatchObject([
      { senderAccountId: erin.id, inboxUrl: `${actorUri("carol")}/inbox`, activity: { type: "Follow" } },
    ]);
    expect(await (await follow(alice.id)).text()).toContain("You are following");
    expect(await relationship(erin, alice.id)).toMatchObject({ following: true });
    expect((await follow(erin.id)).status).toBe(404);
  });
});

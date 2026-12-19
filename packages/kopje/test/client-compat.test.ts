import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  Account,
  GroupedNotifications,
  MediaAttachment,
  Notification,
  Relationship,
  Status,
} from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import worker from "../src/worker";
import { actorUri, addActor, deliverSigned, installRemote, type Remote } from "./federation-support";
import { call, ORIGIN, OWNER_EMAIL } from "./support";

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "compat-client";
const AS = "https://www.w3.org/ns/activitystreams";
const ELK = { origin: "https://elk.zone" };
const QUEUE_BATCH_LIMIT_BYTES = 256 * 1024;

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; uri: string; token: string };

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAN0lEQVR4nAXBgQAAMAzEwOAU4iGK8ziDKESwdgc4uFh8KEKcuLHxRSPUqVtbX7XCOeeePd/p+QG+ICSRjfsSsAAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

async function member(name: string): Promise<Member> {
  const username = `local_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
  await store().signIn(email, session, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  const token = randomToken();
  await store().createToken({
    token_hash: await sha256Hex(token),
    client_id: CLIENT_ID,
    account_id: id,
    scopes: "read write follow",
    created_at: Date.now(),
  });
  return { id, username, uri: `${ORIGIN}/ap/users/${username}`, token };
}

const bearer = (who: Member) => ({ authorization: `Bearer ${who.token}` });

async function get<T>(path: string, who: Member): Promise<T> {
  const response = await call(path, { headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

const codeOf = async (path: string, who: Member, method = "GET") =>
  (await call(path, { method, headers: bearer(who) })).status;

async function upload(who: Member, description = ""): Promise<MediaAttachment> {
  const body = new FormData();
  body.append("file", new File([PNG], "a.png", { type: "image/png" }));
  body.append("description", description);
  const request = new Request(`${ORIGIN}/api/v2/media`, { method: "POST", headers: bearer(who), body });
  const response = await exports.default.fetch(request);
  expect(response.status).toBe(200);
  return response.json<MediaAttachment>();
}

const publish = (who: Member, status: string, more: Doc = {}) =>
  send<Status>("/api/v1/statuses", who, { status, ...more });
const act = (who: Member, status: { id: string }, action: string) =>
  send<Status>(`/api/v1/statuses/${status.id}/${action}`, who);
const follow = (who: Member, target: Member) => send<Relationship>(`/api/v1/accounts/${target.id}/follow`, who);

const r2Key = (media: MediaAttachment) => `files/${new URL(media.url ?? "").pathname.split("/")[2] ?? ""}/full`;
const isStored = async (media: MediaAttachment) => (await env.MEDIA.head(r2Key(media))) !== null;

const allowedOrigin = (response: Response) => response.headers.get("access-control-allow-origin");

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "Compat Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  remote = await installRemote();
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a client served from another origin", () => {
  it("is answered its preflight without a token", async () => {
    const preflight = await call("/api/v1/timelines/home", {
      method: "OPTIONS",
      headers: {
        ...ELK,
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(allowedOrigin(preflight)).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization,Content-Type,Idempotency-Key");
    expect(preflight.headers.get("access-control-max-age")).toBe("86400");
  });

  it("reads the API, its pagination, its errors and the token endpoints", async () => {
    await publish(alice, "First of two");
    await publish(alice, "Second of two");
    const page = await call("/api/v1/timelines/home?limit=1", { headers: { ...ELK, ...bearer(alice) } });
    expect(page.status).toBe(200);
    expect(page.headers.get("link")).toContain('rel="next"');
    expect(allowedOrigin(page)).toBe("*");
    expect(page.headers.get("access-control-expose-headers")).toBe("Link");

    const token = await call("/oauth/token", { form: { grant_type: "authorization_code" }, origin: ELK.origin });
    expect(token.status).toBeGreaterThanOrEqual(400);
    expect(allowedOrigin(token)).toBe("*");
    expect(token.headers.get("access-control-expose-headers")).toBe("Link");
    const revoked = await call("/oauth/revoke", { form: { token: "unknown" }, origin: ELK.origin });
    expect(allowedOrigin(revoked)).toBe("*");

    const missing = await call("/api/v1/no_such_endpoint", { headers: ELK });
    expect(missing.status).toBe(404);
    expect(allowedOrigin(missing)).toBe("*");
    const unauthorized = await call("/api/v1/timelines/home", { headers: ELK });
    expect(unauthorized.status).toBe(401);
    expect(allowedOrigin(unauthorized)).toBe("*");

    const down = {
      getByName: () => {
        throw new Error("the store is down");
      },
    } as unknown as Env["STORE"];
    const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/api/v1/instance`, { headers: ELK });
    const failed = await worker.fetch(request, { ...env, STORE: down }, {} as ExecutionContext);
    expect(failed.status).toBe(500);
    expect(allowedOrigin(failed)).toBe("*");
  });

  it("reads discovery and actor documents, and no page a signed-in browser acts on", async () => {
    const actor = { headers: { ...ELK, accept: "application/activity+json" } };
    const open = [
      await call(`/.well-known/webfinger?resource=acct:${alice.username}@kopje.test`, { headers: ELK }),
      await call("/.well-known/nodeinfo", { headers: ELK }),
      await call("/nodeinfo/2.1", { headers: ELK }),
      await call(`/ap/users/${alice.username}`, actor),
    ];
    for (const response of open) {
      expect(response.status, response.url).toBe(200);
      expect(allowedOrigin(response), response.url).toBe("*");
      expect(response.headers.get("access-control-expose-headers"), response.url).toBeNull();
    }
    const closed = [
      "/oauth/authorize?client_id=compat-client&response_type=code&redirect_uri=urn:ietf:wg:oauth:2.0:oob",
      "/settings",
      "/login",
      "/setup",
      "/admin/export",
      "/inbox",
      "/ap/inbox",
      `/@${alice.username}`,
      `/ap/users/${alice.username}/outbox`,
    ];
    for (const path of closed) {
      expect(allowedOrigin(await call(path, { headers: ELK })), path).toBeNull();
      const preflight = await call(path, { method: "OPTIONS", headers: ELK });
      expect(allowedOrigin(preflight), path).toBeNull();
    }
  });
});

describe("a filter that blurs", () => {
  it("leaves the status in its lists and says so, as a warning filter does", async () => {
    const created = await send<{ id: string; filter_action: string }>("/api/v2/filters", alice, {
      title: "Blurred",
      context: ["public"],
      filter_action: "blur",
      keywords_attributes: [{ keyword: "blurword", whole_word: false }],
    });
    expect(created.filter_action).toBe("blur");
    const status = await publish(ben, "A picture with a blurword");
    const listed = (await get<Status[]>("/api/v1/timelines/public?limit=40", alice)).find(
      (shown) => shown.id === status.id,
    );
    expect(listed?.filtered).toMatchObject([
      { filter: { id: created.id, title: "Blurred", filter_action: "blur" }, keyword_matches: ["blurword"] },
    ]);
    const legacy = await get<{ phrase: string; irreversible: boolean }[]>("/api/v1/filters", alice);
    expect(legacy).toMatchObject([{ phrase: "blurword", irreversible: false }]);

    await send(`/api/v2/filters/${created.id}`, alice, { filter_action: "hide" }, "PUT");
    const hidden = await get<Status[]>("/api/v1/timelines/public?limit=40", alice);
    expect(hidden.some((shown) => shown.id === status.id)).toBe(false);
    await send(`/api/v2/filters/${created.id}`, alice, {}, "DELETE");
  });
});

describe("deleting an upload", () => {
  it("removes the account's own unattached upload and its files", async () => {
    const media = await upload(alice);
    expect(await isStored(media)).toBe(true);
    expect(await codeOf(`/api/v1/media/${media.id}`, ben, "DELETE")).toBe(404);
    expect(await isStored(media)).toBe(true);

    expect(await send(`/api/v1/media/${media.id}`, alice, undefined, "DELETE")).toEqual({});
    expect(await isStored(media)).toBe(false);
    expect(await codeOf(`/api/v1/media/${media.id}`, alice)).toBe(404);
    expect(await codeOf(`/api/v1/media/${media.id}`, alice, "DELETE")).toBe(404);
  });

  it("refuses one a status shows, showed before an edit, or a scheduled status keeps", async () => {
    const shown = await upload(alice);
    const status = await publish(alice, "With a picture", { media_ids: [shown.id] });
    const edited = await upload(alice);
    const before = await publish(alice, "Edited later", { media_ids: [edited.id] });
    await send(`/api/v1/statuses/${before.id}`, alice, { status: "Edited", media_ids: [] }, "PUT");
    const kept = await upload(alice);
    const scheduled_at = new Date(Date.now() + 3_600_000).toISOString();
    await publish(alice, "Later", { scheduled_at, media_ids: [kept.id] });

    for (const media of [shown, edited, kept]) {
      const refused = await call(`/api/v1/media/${media.id}`, { method: "DELETE", headers: bearer(alice) });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toEqual({ error: "Media attachment is currently used by a status" });
      expect(await isStored(media)).toBe(true);
    }
    expect((await get<Status>(`/api/v1/statuses/${status.id}`, alice)).media_attachments).toHaveLength(1);
  });
});

describe("grouped notifications", () => {
  const grouped = (query = "") => get<GroupedNotifications>(`/api/v2/notifications${query}`, alice);
  const unread = async (version: string, query = "") =>
    (await get<{ count: number }>(`/api/${version}/notifications/unread_count${query}`, alice)).count;
  let liked: Status;
  let mention: Status;

  it("groups the favourites and boosts of a status, newest group first", async () => {
    liked = await publish(alice, "Like and boost me");
    await act(ben, liked, "favourite");
    await act(cara, liked, "favourite");
    await act(ben, liked, "reblog");
    await follow(ben, alice);
    await follow(cara, alice);
    mention = await publish(cara, `@${alice.username} a spoilerword for you`);

    const single = await get<Notification[]>("/api/v1/notifications?limit=40", alice);
    expect(single.map((notification) => notification.type)).toEqual([
      "mention",
      "follow",
      "follow",
      "reblog",
      "favourite",
      "favourite",
    ]);
    const response = await call("/api/v2/notifications", { headers: bearer(alice) });
    expect(response.status).toBe(200);
    const newestId = single[0]?.id ?? "";
    const oldestId = single.at(-1)?.id ?? "";
    expect(response.headers.get("link")).toBe(
      `<${ORIGIN}/api/v2/notifications?max_id=${oldestId}>; rel="next", ` +
        `<${ORIGIN}/api/v2/notifications?min_id=${newestId}>; rel="prev"`,
    );
    const { accounts, statuses, notification_groups: groups, ...rest } = await response.json<GroupedNotifications>();
    expect(rest).toEqual({});
    expect(groups).toEqual([
      {
        group_key: `ungrouped-${newestId}`,
        notifications_count: 1,
        type: "mention",
        most_recent_notification_id: newestId,
        page_min_id: newestId,
        page_max_id: newestId,
        latest_page_notification_at: single[0]?.created_at,
        sample_account_ids: [cara.id],
        status_id: mention.id,
      },
      expect.objectContaining({ group_key: `ungrouped-${single[1]?.id}`, type: "follow" }),
      expect.objectContaining({ group_key: `ungrouped-${single[2]?.id}`, type: "follow" }),
      expect.objectContaining({ group_key: `reblog-${liked.id}`, notifications_count: 1, status_id: liked.id }),
      {
        group_key: `favourite-${liked.id}`,
        notifications_count: 2,
        type: "favourite",
        most_recent_notification_id: single[4]?.id,
        page_min_id: oldestId,
        page_max_id: single[4]?.id,
        latest_page_notification_at: single[4]?.created_at,
        sample_account_ids: [cara.id, ben.id],
        status_id: liked.id,
      },
    ]);
    expect(groups[1]).not.toHaveProperty("status_id");
    expect(statuses.map((status) => status.id).toSorted()).toEqual([liked.id, mention.id].toSorted());
    expect(accounts.map((account) => account.id).toSorted()).toEqual([alice.id, ben.id, cara.id].toSorted());
    expect(accounts[0]).toHaveProperty("followers_count");
  });

  it("groups follows when asked, filters by type, and pages group by group", async () => {
    const withFollows = await grouped("?grouped_types[]=follow&grouped_types[]=mention");
    expect(withFollows.notification_groups.map((group) => [group.group_key, group.notifications_count])).toEqual([
      [expect.stringMatching(/^ungrouped-/), 1],
      ["follow", 2],
      [expect.stringMatching(/^ungrouped-/), 1],
      [expect.stringMatching(/^ungrouped-/), 1],
      [expect.stringMatching(/^ungrouped-/), 1],
    ]);
    expect(withFollows.notification_groups[1]?.sample_account_ids).toEqual([cara.id, ben.id]);

    const favourites = await grouped("?types[]=favourite");
    expect(favourites.notification_groups.map((group) => group.group_key)).toEqual([`favourite-${liked.id}`]);
    const others = await grouped("?exclude_types[]=favourite&exclude_types[]=follow");
    expect(others.notification_groups.map((group) => group.type)).toEqual(["mention", "reblog"]);
    const fromBen = await grouped(`?account_id=${ben.id}`);
    expect(fromBen.notification_groups.map((group) => [group.type, group.notifications_count])).toEqual([
      ["follow", 1],
      ["reblog", 1],
      ["favourite", 1],
    ]);

    const seen: [string, number][] = [];
    let path = "/api/v2/notifications?limit=2";
    for (let pages = 0; path !== "" && pages < 10; pages++) {
      const response = await call(path, { headers: bearer(alice) });
      const page = await response.json<GroupedNotifications>();
      expect(page.notification_groups.length).toBeLessThanOrEqual(2);
      seen.push(...page.notification_groups.map((group): [string, number] => [group.type, group.notifications_count]));
      const next = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1] ?? "";
      path = next.replace(ORIGIN, "");
    }
    expect(seen).toEqual([
      ["mention", 1],
      ["follow", 1],
      ["follow", 1],
      ["reblog", 1],
      ["favourite", 2],
    ]);
    const newer = await grouped(`?min_id=${favourites.notification_groups[0]?.most_recent_notification_id}&limit=2`);
    expect(newer.notification_groups.map((group) => group.type)).toEqual(["follow", "reblog"]);
  });

  it("tells accounts in part when asked, and refuses another expansion", async () => {
    const { accounts, partial_accounts: partial } = await grouped("?expand_accounts=partial_avatars&types[]=favourite");
    expect(accounts.map((account) => account.id).toSorted()).toEqual([alice.id, cara.id].toSorted());
    expect(partial).toEqual([
      {
        id: ben.id,
        acct: ben.username,
        url: `${ORIGIN}/@${ben.username}`,
        avatar: expect.stringContaining(ORIGIN),
        avatar_static: expect.stringContaining(ORIGIN),
        locked: false,
        bot: false,
      },
    ]);
    expect(await codeOf("/api/v2/notifications?expand_accounts=none", alice)).toBe(400);
    expect(await codeOf("/api/v2/notifications", ben)).toBe(200);
    expect((await call("/api/v2/notifications")).status).toBe(401);
  });

  it("reads one group by its key, with its accounts", async () => {
    const key = `favourite-${liked.id}`;
    const found = await grouped(`/${key}`);
    expect(found.notification_groups).toHaveLength(1);
    expect(found.notification_groups[0]).toMatchObject({
      group_key: key,
      notifications_count: 2,
      sample_account_ids: [cara.id, ben.id],
      status_id: liked.id,
    });
    expect(found.notification_groups[0]).not.toHaveProperty("page_min_id");
    expect(found.statuses.map((status) => status.id)).toEqual([liked.id]);
    const actors = await get<Account[]>(`/api/v2/notifications/${key}/accounts`, alice);
    expect(actors.map((account) => account.id)).toEqual([cara.id, ben.id]);
    expect((await grouped("/follow")).notification_groups[0]?.notifications_count).toBe(2);

    for (const missing of ["favourite-1", "ungrouped-1", "mention-1", "nonsense"]) {
      expect(await codeOf(`/api/v2/notifications/${missing}`, alice), missing).toBe(404);
      expect(await codeOf(`/api/v2/notifications/${missing}/accounts`, alice), missing).toBe(404);
      expect(await codeOf(`/api/v2/notifications/${missing}/dismiss`, alice, "POST"), missing).toBe(404);
    }
    expect(await codeOf(`/api/v2/notifications/${key}`, ben)).toBe(404);
  });

  it("counts what is newer than the read marker, by notification and by group", async () => {
    expect([await unread("v1"), await unread("v2")]).toEqual([6, 5]);
    expect([await unread("v1", "?limit=3"), await unread("v2", "?limit=3")]).toEqual([3, 3]);
    expect(await unread("v2", "?grouped_types[]=follow")).toBe(5);
    expect(await unread("v2", "?types[]=favourite")).toBe(1);

    const single = await get<Notification[]>("/api/v1/notifications?limit=40", alice);
    await send("/api/v1/markers", alice, { notifications: { last_read_id: single[3]?.id } });
    expect([await unread("v1"), await unread("v2")]).toEqual([3, 3]);
    await send("/api/v1/markers", alice, { notifications: { last_read_id: single[0]?.id } });
    expect([await unread("v1"), await unread("v2")]).toEqual([0, 0]);
  });

  it("leaves out a group whose status a filter hides", async () => {
    const filter = await send<{ id: string }>("/api/v2/filters", alice, {
      title: "Spoilers",
      context: ["notifications"],
      filter_action: "hide",
      keywords_attributes: [{ keyword: "spoilerword", whole_word: false }],
    });
    expect((await grouped()).notification_groups.map((group) => group.type)).not.toContain("mention");
    await send(`/api/v2/filters/${filter.id}`, alice, { filter_action: "warn" }, "PUT");
    const warned = await grouped("?types[]=mention");
    expect(warned.statuses[0]?.filtered).toMatchObject([{ filter: { title: "Spoilers", filter_action: "warn" } }]);
    await send(`/api/v2/filters/${filter.id}`, alice, {}, "DELETE");
  });

  it("dismisses a group whole, and clears the rest", async () => {
    expect(await send(`/api/v2/notifications/favourite-${liked.id}/dismiss`, alice)).toEqual({});
    expect(await codeOf(`/api/v2/notifications/favourite-${liked.id}/dismiss`, alice, "POST")).toBe(404);
    const left = await get<Notification[]>("/api/v1/notifications?limit=40", alice);
    expect(left.map((notification) => notification.type)).toEqual(["mention", "follow", "follow", "reblog"]);

    const lone = `ungrouped-${left[0]?.id}`;
    expect(await send(`/api/v2/notifications/${lone}/dismiss`, alice)).toEqual({});
    expect((await grouped()).notification_groups.map((group) => group.type)).toEqual(["follow", "follow", "reblog"]);

    expect(await send("/api/v2/notifications/clear", alice)).toEqual({});
    expect(await grouped()).toEqual({ accounts: [], statuses: [], notification_groups: [] });
    expect((await call("/api/v2/notifications", { headers: bearer(alice) })).headers.get("link")).toBeNull();
  });
});

describe("the fan-out of a large activity", () => {
  it("splits its Queue batches under the size limit of one sendBatch call", async () => {
    const author = await member("dora");
    const followers = Array.from({ length: 25 }, (_, index) => `fan${index}`);
    for (const name of followers) {
      addActor(remote, name, { endpoints: {} });
      const activity = { "@context": AS, id: `${actorUri(name)}#follow-dora`, type: "Follow", object: author.uri };
      expect((await deliverSigned(remote, name, activity)).status).toBe(202);
    }
    const description = "縁側で昼寝をしている三毛猫の写真。".repeat(100).slice(0, 1500);
    expect([...description]).toHaveLength(1500);
    const media = [];
    for (let index = 0; index < 4; index++) {
      media.push(await upload(author, description));
    }

    const sendBatch = vi.spyOn(env.QUEUE, "sendBatch");
    const from = sendBatch.mock.calls.length;
    await publish(author, "Four pictures of one cat", { media_ids: media.map((item) => item.id) });
    const batches = sendBatch.mock.calls
      .slice(from)
      .map(([messages]) => [...messages].map((message) => message.body as { inboxUrl: string; kind: string }))
      .filter((bodies) => bodies.every((body) => body.kind === "ap-deliver"));
    const bytesOf = (bodies: unknown[]) =>
      bodies.reduce<number>((sum, body) => sum + new TextEncoder().encode(JSON.stringify(body)).byteLength, 0);

    expect(
      batches
        .flat()
        .map((body) => body.inboxUrl)
        .toSorted(),
    ).toEqual(followers.map((name) => `${actorUri(name)}/inbox`).toSorted());
    expect(bytesOf(batches.flat())).toBeGreaterThan(QUEUE_BATCH_LIMIT_BYTES);
    expect(batches.length).toBeGreaterThan(1);
    for (const bodies of batches) {
      expect(bodies.length).toBeGreaterThan(0);
      expect(bytesOf(bodies)).toBeLessThanOrEqual(200_000);
    }
  });
});

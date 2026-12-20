import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import { isQuoteCheck } from "../src/federation/quote-verification";
import { isCardCrawl } from "../src/mastodon/cards";
import type { Notification, Quote, Status } from "../src/mastodon/types";
import {
  actorUri,
  addActor,
  deliverSigned,
  delivered,
  drain,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import {
  act,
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
  MINUTE,
  publish,
  runCron,
  send,
  teardown,
  travel,
} from "./harness";
import { assertStoreInvariants } from "./invariants";
import { call, ORIGIN } from "./support";

const QUOTE_REQUEST_CONTEXT = [AS, { QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" }];
const AP_JSON = { accept: "application/activity+json" };

type Scheduled = { id: string; params: { quoted_status_id: string | null; quote_approval_policy: string | null } };

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;

const authOf = (who?: Member) => (who === undefined ? {} : { headers: bearer(who) });
const post = (who: Member, json: Doc) => call("/api/v1/statuses", { json, ...authOf(who) });
const quoteBy = (who: Member, target: { id: string }, status: string, more: Doc = {}) =>
  publish(who, status, { quoted_status_id: target.id, ...more });
const read = (who: Member, id: string) => get<Status>(`/api/v1/statuses/${id}`, who);
const quoteOf = (status: Status) => status.quote as Quote | null;
const quotesOf = (target: { id: string }, who?: Member, query = "") =>
  call(`/api/v1/statuses/${target.id}/quotes${query}`, authOf(who));
const quoteIdsOf = async (target: { id: string }, who?: Member) =>
  (await (await quotesOf(target, who)).json<Status[]>()).map((status) => status.id);
const setPolicy = (who: Member, target: { id: string }, policy: unknown, method = "PUT") =>
  call(`/api/v1/statuses/${target.id}/interaction_policy`, {
    method,
    json: { quote_approval_policy: policy },
    ...authOf(who),
  });
const revoke = (who: Member, target: { id: string }, quoting: { id: string }) =>
  call(`/api/v1/statuses/${target.id}/quotes/${quoting.id}/revoke`, { method: "POST", ...authOf(who) });

async function told(who: Member, type: string): Promise<Notification[]> {
  return get<Notification[]>(`/api/v1/notifications?types[]=${type}`, who);
}

const deliveries = () => (remote.queued as unknown[]).filter((body) => (body as Doc).kind === "ap-deliver");

// The queued activities of a type, each with the inbox it goes to; they stay queued.
function sentOf(type: string): { inbox: string; activity: Doc }[] {
  return (deliveries() as DeliveryMessage[])
    .filter((message) => message.activity.type === type)
    .map((message) => ({ inbox: message.inboxUrl, activity: message.activity }));
}

const checks = () => (remote.queued as unknown[]).filter(isQuoteCheck);

async function inbox(name: string, activity: Doc): Promise<void> {
  expect((await deliverSigned(remote, name, activity)).status, String(activity.id)).toBe(202);
}

const noteUri = (name: string, slug: string) => `${actorUri(name)}/statuses/${slug}`;

// A public note that mentions alice, so CoreStore keeps it whoever wrote it.
function noteBy(name: string, slug: string, more: Doc = {}): Doc & { id: string } {
  return {
    id: noteUri(name, slug),
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${slug} of ${name}</p>`,
    published: new Date().toISOString(),
    url: `${REMOTE}/@${name}/${slug}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`, alice.uri],
    tag: [{ type: "Mention", href: alice.uri, name: `@${alice.username}@kopje.test` }],
    ...more,
  };
}

const canQuote = (...approvers: string[]) => ({ interactionPolicy: { canQuote: { automaticApproval: approvers } } });

const create = (name: string, note: Doc & { id: string }) =>
  inbox(name, { id: `${note.id}/activity`, type: "Create", object: note });

async function cached(uri: string, who: Member = alice): Promise<Status> {
  const path = `/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`;
  const { statuses } = await get<{ statuses: Status[] }>(path, who);
  expect(statuses, uri).toHaveLength(1);
  return statuses[0] as Status;
}

async function delivering(name: string, slug: string, more: Doc = {}): Promise<Status> {
  const note = noteBy(name, slug, more);
  await create(name, note);
  return cached(note.id);
}

function stamp(name: string, slug: string, quotingUri: string, quotedUri: string, more: Doc = {}): string {
  const id = `${actorUri(name)}/quote_authorizations/${slug}`;
  remote.documents.set(id, {
    "@context": AS,
    id,
    type: "QuoteAuthorization",
    attributedTo: actorUri(name),
    interactingObject: quotingUri,
    interactionTarget: quotedUri,
    ...more,
  });
  return id;
}

const requestOf = (name: string, note: Doc & { id: string }, targetUri: string, more: Doc = {}) =>
  inbox(name, { id: `${note.id}#quote-request`, type: "QuoteRequest", object: targetUri, instrument: note, ...more });

async function localDocument(url: string): Promise<{ status: number; body: Doc }> {
  const response = await exports.default.fetch(new Request(url, { headers: AP_JSON }));
  return { status: response.status, body: response.status === 200 ? await response.json<Doc>() : {} };
}

const updatesOf = (frames: Frame[]) =>
  frames.filter((frame) => frame.event === "status.update").map((frame) => JSON.parse(frame.payload ?? "{}") as Status);

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  addActor(remote, "rita");
  addActor(remote, "rob");
  alice = await member("alice");
  ben = await member("ben");
  cara = await member("cara");
  for (const followed of [alice, ben]) {
    await inbox("rita", {
      id: `${REMOTE}/activities/follow-${followed.username}`,
      type: "Follow",
      object: followed.uri,
    });
  }
  remote.queued.splice(0);
});

beforeEach(() => {
  remote.queued.splice(0);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(teardown);

describe("the quote API level", () => {
  it("says it serves Mastodon's quote endpoints", async () => {
    const instance = await get<{ api_versions: { mastodon: number } }>("/api/v2/instance");
    expect(instance.api_versions.mastodon).toBe(7);
  });
});

describe("quoting a local status", () => {
  it("accepts the quote at once, stamps it, counts it and tells the quoted author", async () => {
    const target = await publish(alice, "Quote me");
    expect(target.quote).toBeNull();
    expect(target.quote_approval).toEqual({ automatic: ["public"], manual: [], current_user: "automatic" });

    const quoting = await quoteBy(ben, target, "Look at this");
    expect(quoting.content).toBe(
      `<p>Look at this</p><p class="quote-inline">RE: <a href="${alice.url}/${target.id}" target="_blank" ` +
        `rel="nofollow noopener" translate="no"><span class="invisible">https://</span><span class="ellipsis">` +
        `${`kopje.test/@${alice.username}/${target.id}`.slice(0, 30)}</span><span class="invisible">` +
        `${`kopje.test/@${alice.username}/${target.id}`.slice(30)}</span></a></p>`,
    );
    expect(quoteOf(quoting)).toMatchObject({ state: "accepted", quoted_status: { id: target.id, quotes_count: 1 } });
    expect((await read(alice, target.id)).quotes_count).toBe(1);
    expect(await told(alice, "quote")).toMatchObject([{ account: { id: ben.id }, status: { id: quoting.id } }]);

    const { body: note } = await localDocument(quoting.uri);
    expect(note).toMatchObject({
      quote: target.uri,
      _misskey_quote: target.uri,
      quoteUri: target.uri,
      quoteAuthorization: expect.stringMatching(
        new RegExp(`^${ORIGIN}/ap/users/${alice.username}/quote_authorizations/\\d+$`),
      ),
      interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } },
    });
    const authorization = await localDocument(String(note.quoteAuthorization));
    expect(authorization.body).toMatchObject({
      id: note.quoteAuthorization,
      type: "QuoteAuthorization",
      attributedTo: alice.uri,
      interactingObject: quoting.uri,
      interactionTarget: target.uri,
    });
    const create = sentOf("Create").find(({ activity }) => (activity.object as Doc).id === quoting.uri);
    expect(create?.activity.object).toMatchObject({ quote: target.uri, quoteAuthorization: note.quoteAuthorization });
    expect(sentOf("QuoteRequest")).toEqual([]);
  });

  it("posts a quote without text, and nests quotes one hop deep", async () => {
    const target = await publish(alice, "The first post");
    const first = await quoteBy(ben, target, "");
    expect(first.content).toMatch(/^<p class="quote-inline">RE: /);
    const second = await quoteBy(cara, first, "A quote of a quote");
    const nested = quoteOf(second)?.quoted_status;
    expect(nested?.id).toBe(first.id);
    expect(nested?.quote).toEqual({ state: "accepted", quoted_status_id: target.id });
    const [inList] = await (await quotesOf(first, cara)).json<Status[]>();
    expect(quoteOf(inList as Status)?.quoted_status?.quote).toEqual({ state: "accepted", quoted_status_id: target.id });
  });

  it("tells the author of an accepted quote when the quoted status is edited", async () => {
    const target = await publish(alice, "Before the edit");
    const quoting = await quoteBy(ben, target, "Worth reading");
    await quoteBy(alice, target, "My own quote of it");
    await send<Status>(`/api/v1/statuses/${target.id}`, alice, { status: "After the edit" }, "PUT");
    const updates = (await told(ben, "quoted_update")).filter((update) => update.status?.id === quoting.id);
    expect(updates).toMatchObject([{ type: "quoted_update", account: { id: alice.id } }]);
    expect(quoteOf(updates[0]?.status as Status)?.quoted_status?.content).toBe("<p>After the edit</p>");
    expect(await told(alice, "quoted_update")).toEqual([]);
  });

  it("keeps the fallback line and the policy of a quoting status through an edit", async () => {
    const target = await publish(alice, "Stays quoted");
    const quoting = await quoteBy(ben, target, "First wording", { quote_approval_policy: "followers" });
    const fallback = /<p class="quote-inline">.*<\/p>$/.exec(quoting.content ?? "")?.[0] ?? "";
    expect(fallback).not.toBe("");
    const edited = await send<Status>(`/api/v1/statuses/${quoting.id}`, ben, { status: "Second wording" }, "PUT");
    expect(edited.content).toBe(`<p>Second wording</p>${fallback}`);
    expect(quoteOf(edited)).toMatchObject({ state: "accepted", quoted_status: { id: target.id } });
    expect(edited.quote_approval.automatic).toEqual(["followers"]);
    expect(edited.card).toBeNull();
    expect((remote.queued as unknown[]).filter(isCardCrawl)).toEqual([]);

    const reworded = { status: "Second wording", quote_approval_policy: "public" };
    const opened = await send<Status>(`/api/v1/statuses/${quoting.id}`, ben, reworded, "PUT");
    expect(opened.quote_approval.automatic).toEqual(["public"]);
    expect(opened.edited_at).toBe(edited.edited_at);
    const update = sentOf("Update").at(-1)?.activity.object as Doc;
    expect(update).toMatchObject({ id: quoting.uri, ...canQuote(PUBLIC) });
    const invalid = { status: "Third wording", quote_approval_policy: "following" };
    const refused = await call(`/api/v1/statuses/${quoting.id}`, { method: "PUT", json: invalid, ...authOf(ben) });
    expect(refused.status).toBe(422);
  });

  it("shows the quote on the quoting status's page and lists it under the quoted status's Quotes tab", async () => {
    const target = await publish(alice, "On the public pages");
    const quoting = await quoteBy(ben, target, "Quoted for the web");
    const page = await (await call(`/@${ben.username}/${quoting.id}`)).text();
    expect(page).toContain('class="quote"');
    expect(page).toContain("On the public pages");
    const targetPage = await (await call(`/@${alice.username}/${target.id}`)).text();
    expect(targetPage).toContain(`/@${alice.username}/${target.id}/quotes`);
    const tab = await call(`/@${alice.username}/${target.id}/quotes`);
    expect(tab.status).toBe(200);
    const listed = await tab.text();
    expect(listed).toContain("Quoted for the web");
    expect(listed).toContain("Quoting this post");
    expect(listed).not.toContain("No quotes yet.");
    expect(await (await call(`/@${ben.username}/${quoting.id}/quotes`)).text()).toContain("No quotes yet.");
  });
});

describe("who may quote a status", () => {
  it("refuses a policy outside the list, a missing or unreadable target, a boost and a direct status", async () => {
    const target = await publish(alice, "A quotable post");
    const refused = await post(ben, { status: "x", quoted_status_id: target.id, quote_approval_policy: "everyone" });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      error: "Validation failed: Quote approval policy is not included in the list",
    });
    expect((await post(ben, { status: "x", quoted_status_id: "1" })).status).toBe(404);

    const hidden = await publish(alice, "Followers only", { visibility: "private" });
    expect(hidden.quote_approval).toEqual({ automatic: [], manual: [], current_user: "automatic" });
    expect((await post(cara, { status: "x", quoted_status_id: hidden.id })).status).toBe(404);
    const own = await quoteBy(alice, hidden, "My own private post", { visibility: "private" });
    expect(quoteOf(own)).toMatchObject({ state: "accepted", quoted_status: { id: hidden.id, quotes_count: 0 } });
    expect(own.quote_approval.automatic).toEqual([]);

    const boost = await act(cara, target, "reblog");
    expect((await post(ben, { status: "x", quoted_status_id: boost.id })).status).toBe(422);
    const direct = await publish(alice, `@${ben.username} between us`, { visibility: "direct" });
    expect((await post(alice, { status: "x", quoted_status_id: direct.id })).status).toBe(422);
    expect((await post(ben, { status: "x", quoted_status_id: target.id, visibility: "direct" })).status).toBe(422);
    expect(await quoteIdsOf(target, alice)).toEqual([]);
  });

  it("admits everyone, followers or nobody but the author, as the status's policy says", async () => {
    const closed = await publish(alice, "Nobody quotes this", { quote_approval_policy: "nobody" });
    expect(closed.quote_approval).toEqual({ automatic: [], manual: [], current_user: "automatic" });
    expect((await read(cara, closed.id)).quote_approval.current_user).toBe("denied");
    expect((await post(cara, { status: "x", quoted_status_id: closed.id })).status).toBe(403);
    expect(quoteOf(await quoteBy(alice, closed, "But I may"))?.state).toBe("accepted");

    const followers = await publish(alice, "Followers quote this", { quote_approval_policy: "followers" });
    expect((await read(cara, followers.id)).quote_approval).toEqual({
      automatic: ["followers"],
      manual: [],
      current_user: "denied",
    });
    expect((await post(cara, { status: "x", quoted_status_id: followers.id })).status).toBe(403);
    await send(`/api/v1/accounts/${alice.id}/follow`, cara);
    expect((await read(cara, followers.id)).quote_approval.current_user).toBe("automatic");
    expect(quoteOf(await quoteBy(cara, followers, "As a follower"))?.state).toBe("accepted");
    await send(`/api/v1/accounts/${alice.id}/unfollow`, cara);

    const open = await publish(alice, "Anyone quotes this");
    expect((await read(cara, open.id)).quote_approval.current_user).toBe("automatic");
    expect((await get<Status>(`/api/v1/statuses/${open.id}`)).quote_approval.current_user).toBe("denied");
    await send(`/api/v1/accounts/${alice.id}/block`, cara);
    expect((await read(cara, open.id)).quote_approval.current_user).toBe("denied");
    expect((await post(cara, { status: "x", quoted_status_id: open.id })).status).toBe(403);
    await send(`/api/v1/accounts/${alice.id}/unblock`, cara);
  });

  it("keeps a quote of the author's own followers-only status followers-only, whatever it asks for", async () => {
    const guarded = await publish(alice, "For my followers", "private");
    const before = (await get<{ statuses_count: number }>(`/api/v1/accounts/${alice.id}`)).statuses_count;
    for (const visibility of ["public", "unlisted"]) {
      remote.queued.splice(0);
      const quoting = await quoteBy(alice, guarded, `Quoted as ${visibility}`, { visibility });
      expect(quoting, visibility).toMatchObject({ visibility: "private", quote: { state: "accepted" } });
      expect(quoting.quote_approval, visibility).toMatchObject({ automatic: [], manual: [] });
      expect(await idsOf("/api/v1/timelines/public?local=true"), visibility).not.toContain(quoting.id);
      expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses`, cara), visibility).not.toContain(quoting.id);
      expect((await call(`/api/v1/statuses/${quoting.id}`, authOf(cara))).status, visibility).toBe(404);
      expect(
        sentOf("Create").map(({ activity }) => activity),
        visibility,
      ).toMatchObject([
        { to: [`${alice.uri}/followers`], cc: [], object: { id: quoting.uri, to: [`${alice.uri}/followers`], cc: [] } },
      ]);
    }
    expect((await get<{ statuses_count: number }>(`/api/v1/accounts/${alice.id}`)).statuses_count).toBe(before + 2);
    expect(await quoteBy(alice, guarded, "Quoted for followers", { visibility: "private" })).toMatchObject({
      visibility: "private",
    });
    expect((await read(alice, guarded.id)).quotes_count).toBe(0);
  });

  it("changes a status's policy through interaction_policy and tells other servers", async () => {
    const target = await publish(alice, "Policy under change");
    remote.queued.splice(0);
    const closed = await setPolicy(alice, target, "nobody");
    expect(closed.status).toBe(200);
    expect((await closed.json<Status>()).quote_approval).toEqual({
      automatic: [],
      manual: [],
      current_user: "automatic",
    });
    expect(sentOf("Update").map(({ activity }) => activity.object)).toMatchObject([
      { id: target.uri, ...canQuote(alice.uri) },
    ]);
    expect((await post(ben, { status: "x", quoted_status_id: target.id })).status).toBe(403);

    remote.queued.splice(0);
    expect((await setPolicy(alice, target, "nobody")).status).toBe(200);
    expect(sentOf("Update")).toEqual([]);
    const reopened = await (await setPolicy(alice, target, "followers", "PATCH")).json<Status>();
    expect(reopened.quote_approval.automatic).toEqual(["followers"]);
    expect(sentOf("Update").map(({ activity }) => activity.object)).toMatchObject([canQuote(`${alice.uri}/followers`)]);

    expect((await setPolicy(alice, target, "following")).status).toBe(422);
    expect((await setPolicy(alice, target, undefined)).status).toBe(422);
    expect((await setPolicy(ben, target, "public")).status).toBe(403);
    expect((await setPolicy(alice, { id: "1" }, "public")).status).toBe(404);
    expect((await call(`/api/v1/statuses/${target.id}/interaction_policy`, { method: "PUT", json: {} })).status).toBe(
      401,
    );
  });
});

describe("the quotes of a status", () => {
  it("lists the accepted quotes a viewer may read, newest first and paged", async () => {
    const target = await publish(alice, "Much quoted");
    const first = await quoteBy(ben, target, "First quote");
    const second = await quoteBy(cara, target, "Second quote");
    const hidden = await quoteBy(ben, target, "For my followers", { visibility: "private" });
    expect((await read(alice, target.id)).quotes_count).toBe(2);

    expect(await quoteIdsOf(target, alice)).toEqual([second.id, first.id]);
    expect(await quoteIdsOf(target)).toEqual([second.id, first.id]);
    expect(await quoteIdsOf(target, ben)).toEqual([hidden.id, second.id, first.id]);
    const page = await quotesOf(target, undefined, "?limit=1");
    expect((await page.json<Status[]>()).map((status) => status.id)).toEqual([second.id]);
    expect(page.headers.get("link")).toContain(`/api/v1/statuses/${target.id}/quotes?limit=1&max_id=${second.id}`);
    expect(await (await quotesOf(target, undefined, `?max_id=${second.id}`)).json<Status[]>()).toMatchObject([
      { id: first.id },
    ]);

    const secret = await publish(alice, "Not for cara", { visibility: "private" });
    expect((await quotesOf(secret, cara)).status).toBe(404);
    expect((await quotesOf(secret)).status).toBe(404);
    expect((await quotesOf({ id: "1" }, alice)).status).toBe(404);
  });

  it("lets the quoted author revoke a quote, which tells the quoting author's streams and followers", async () => {
    const target = await publish(alice, "Quoted, then not");
    const quoting = await quoteBy(ben, target, "Soon revoked");
    const { body: before } = await localDocument(quoting.uri);
    expect((await revoke(ben, target, quoting)).status).toBe(403);
    expect((await revoke(alice, target, target)).status).toBe(404);
    expect((await revoke(alice, { id: "1" }, quoting)).status).toBe(404);
    expect((await call(`/api/v1/statuses/${target.id}/quotes/${quoting.id}/revoke`, { method: "POST" })).status).toBe(
      401,
    );

    remote.queued.splice(0);
    const stream = await listen(ben);
    const revoked = await revoke(alice, target, quoting);
    expect(revoked.status).toBe(200);
    expect(await revoked.json<Status>()).toMatchObject({
      id: quoting.id,
      quote: { state: "revoked", quoted_status: null },
    });
    expect(updatesOf(await stream.take(1))).toMatchObject([{ id: quoting.id, quote: { state: "revoked" } }]);
    stream.ws.close();
    expect((await read(alice, target.id)).quotes_count).toBe(0);
    expect(await quoteIdsOf(target, alice)).toEqual([]);
    expect((await localDocument(String(before.quoteAuthorization))).status).toBe(404);
    const update = sentOf("Update").map(({ activity }) => activity.object as Doc);
    expect(update).toMatchObject([{ id: quoting.uri, quote: target.uri }]);
    expect(update[0]).not.toHaveProperty("quoteAuthorization");

    remote.queued.splice(0);
    expect(await (await revoke(alice, target, quoting)).json<Status>()).toMatchObject({ quote: { state: "revoked" } });
    expect(deliveries()).toEqual([]);
  });

  it("marks a quote deleted once the quoted status is gone, and uncounts a deleted quote", async () => {
    const target = await publish(alice, "Soon deleted");
    const quoting = await quoteBy(ben, target, "Quoting what will go");
    const kept = await publish(alice, "Stays");
    const leaving = await quoteBy(ben, kept, "Leaving");
    expect((await read(alice, kept.id)).quotes_count).toBe(1);
    await send(`/api/v1/statuses/${leaving.id}`, ben, {}, "DELETE");
    expect((await read(alice, kept.id)).quotes_count).toBe(0);

    const stream = await listen(ben);
    await send(`/api/v1/statuses/${target.id}`, alice, {}, "DELETE");
    expect(updatesOf(await stream.take(1))).toMatchObject([{ id: quoting.id, quote: { state: "deleted" } }]);
    stream.ws.close();
    expect((await read(ben, quoting.id)).quote).toEqual({ state: "deleted", quoted_status: null });
    const { body: note } = await localDocument(quoting.uri);
    expect(note.quote).toBe(target.uri);
    expect(note).not.toHaveProperty("quoteAuthorization");
  });

  it("presents an accepted quote of a status the viewer may not read as unauthorized", async () => {
    const dana = await member("dana");
    const hidden = await publish(alice, "Not for dana");
    const quoting = await quoteBy(ben, hidden, "A quote dana may read");
    await send(`/api/v1/accounts/${dana.id}/block`, alice);
    expect(quoteOf(await read(ben, quoting.id))?.quoted_status?.id).toBe(hidden.id);
    expect((await read(dana, quoting.id)).quote).toEqual({ state: "unauthorized", quoted_status: null });
    const outer = await quoteBy(dana, quoting, "Two hops from the hidden one");
    expect(quoteOf(outer)?.quoted_status?.quote).toEqual({ state: "unauthorized", quoted_status_id: null });
  });
});

describe("quoting a status of another server", () => {
  it("asks its author with a QuoteRequest, and accepts once the author's stamp is verified", async () => {
    const target = await delivering("rita", "q1", canQuote(PUBLIC));
    expect(target.quote_approval).toEqual({ automatic: ["public"], manual: [], current_user: "automatic" });
    remote.queued.splice(0);
    const quoting = await quoteBy(alice, target, "On rita's note");
    expect(quoting.quote).toEqual({ state: "pending", quoted_status: null });
    expect(quoting.content).toContain(`<p class="quote-inline">RE: <a href="${REMOTE}/@rita/q1"`);
    expect((remote.queued as unknown[]).filter(isCardCrawl)).toEqual([]);
    expect((await read(alice, target.id)).quotes_count).toBe(0);
    const requestUri = `${quoting.uri}#quote-request`;

    const sentFrom = remote.requests.length;
    await drain(remote);
    const request = delivered(remote, sentFrom).find(({ activity }) => activity.type === "QuoteRequest");
    expect(request).toMatchObject({
      inbox: `${actorUri("rita")}/inbox`,
      signedBy: alice.uri,
      activity: {
        id: requestUri,
        actor: alice.uri,
        object: target.uri,
        instrument: { id: quoting.uri, quote: target.uri, _misskey_quote: target.uri, quoteUri: target.uri },
      },
    });
    expect(request?.activity.instrument).not.toHaveProperty("quoteAuthorization");

    const stampUri = stamp("rita", "q1", quoting.uri, target.uri);
    await inbox("rob", {
      id: `${REMOTE}/activities/rob-accepts-q1`,
      type: "Accept",
      object: requestUri,
      result: stampUri,
    });
    expect(checks()).toEqual([]);
    const answer = {
      id: requestUri,
      type: "QuoteRequest",
      actor: alice.uri,
      object: target.uri,
      instrument: quoting.uri,
    };
    await inbox("rita", { id: `${REMOTE}/activities/accept-q1`, type: "Accept", object: answer, result: stampUri });
    expect(checks()).toEqual([{ kind: "verify-quote", domain: "kopje.test", statusId: quoting.id, stampUri }]);
    expect((await read(alice, quoting.id)).quote).toEqual({ state: "pending", quoted_status: null });

    const stream = await listen(alice);
    expect(await drain(remote)).toMatchObject({ retried: 0 });
    expect(updatesOf(await stream.take(1))).toMatchObject([{ id: quoting.id, quote: { state: "accepted" } }]);
    stream.ws.close();
    expect(quoteOf(await read(alice, quoting.id))).toMatchObject({
      state: "accepted",
      quoted_status: { id: target.id, quotes_count: 1 },
    });
    expect(sentOf("Update").map(({ activity }) => activity.object)).toMatchObject([
      { id: quoting.uri, quote: target.uri, quoteAuthorization: stampUri },
    ]);

    await inbox("rita", {
      id: `${stampUri}#delete`,
      type: "Delete",
      object: { id: stampUri, type: "QuoteAuthorization" },
    });
    expect((await read(alice, quoting.id)).quote).toEqual({ state: "revoked", quoted_status: null });
    expect((await read(alice, target.id)).quotes_count).toBe(0);
  });

  it("delays the QuoteRequest on the Queue while sending the Create at once", async () => {
    const target = await delivering("rita", "q-delayed", canQuote(PUBLIC));
    const queueSend = vi.spyOn(env.QUEUE, "send");
    const sendBatch = vi.spyOn(env.QUEUE, "sendBatch");
    const sent = queueSend.mock.calls.length;
    const batched = sendBatch.mock.calls.length;
    const quoting = await quoteBy(alice, target, "Asked after it was told");
    const isA = (type: string) => (body: unknown) =>
      (body as DeliveryMessage).kind === "ap-deliver" && (body as DeliveryMessage).activity.type === type;
    const batchedOf = (type: string) =>
      sendBatch.mock.calls
        .slice(batched)
        .flatMap(([messages]) => [...messages])
        .filter((message) => isA(type)(message.body));

    expect(batchedOf("Create")).toMatchObject([{ body: { activity: { object: { id: quoting.uri } } } }]);
    for (const message of batchedOf("Create")) {
      expect(message).not.toHaveProperty("delaySeconds");
    }
    expect(batchedOf("QuoteRequest")).toEqual([]);
    const requests = queueSend.mock.calls.slice(sent).filter(([body]) => isA("QuoteRequest")(body));
    expect(requests.map(([body]) => body)).toMatchObject([
      { inboxUrl: `${actorUri("rita")}/inbox`, activity: { id: `${quoting.uri}#quote-request` } },
    ]);
    expect(requests.map(([, options]) => options)).toEqual([{ delaySeconds: 3 }]);
  });

  it("leaves the quote rejected after a Reject, unauthorized after a stamp that vouches for another quote", async () => {
    const target = await delivering("rita", "q2", canQuote(PUBLIC));
    const refused = await quoteBy(alice, target, "Will be rejected");
    const stream = await listen(alice);
    await inbox("rita", {
      id: `${REMOTE}/activities/reject-q2`,
      type: "Reject",
      object: `${refused.uri}#quote-request`,
    });
    expect(updatesOf(await stream.take(1))).toMatchObject([{ id: refused.id, quote: { state: "rejected" } }]);
    stream.ws.close();
    expect((await read(alice, refused.id)).quote).toEqual({ state: "rejected", quoted_status: null });

    const mismatched = await quoteBy(alice, target, "Wrongly stamped");
    const wrong = stamp("rita", "q2-wrong", refused.uri, target.uri);
    const accept = { type: "Accept", object: `${mismatched.uri}#quote-request` };
    await inbox("rita", { ...accept, id: `${REMOTE}/activities/accept-q2-wrong`, result: wrong });
    await drain(remote);
    expect((await read(alice, mismatched.id)).quote).toEqual({ state: "unauthorized", quoted_status: null });

    const unstamped = await quoteBy(alice, target, "Stamped by a stranger");
    const foreign = stamp("rob", "q2-foreign", unstamped.uri, target.uri);
    await inbox("rita", {
      id: `${REMOTE}/activities/accept-q2-foreign`,
      type: "Accept",
      object: `${unstamped.uri}#quote-request`,
      result: foreign,
    });
    await drain(remote);
    expect((await read(alice, unstamped.id)).quote).toEqual({ state: "unauthorized", quoted_status: null });

    const gone = await quoteBy(alice, target, "The stamp is gone");
    await inbox("rita", {
      id: `${REMOTE}/activities/accept-q2-gone`,
      type: "Accept",
      object: `${gone.uri}#quote-request`,
      result: `${actorUri("rita")}/quote_authorizations/q2-gone`,
    });
    await drain(remote);
    expect((await read(alice, gone.id)).quote).toEqual({ state: "revoked", quoted_status: null });
    expect((await read(alice, target.id)).quotes_count).toBe(0);
  });

  it("reads the remote policy: its followers, the accounts it follows, or nobody", async () => {
    const followers = await delivering("rita", "p1", canQuote(`${actorUri("rita")}/followers`));
    expect(followers.quote_approval).toEqual({ automatic: ["followers"], manual: [], current_user: "denied" });
    expect((await post(alice, { status: "x", quoted_status_id: followers.id })).status).toBe(403);
    const following = await delivering("rita", "p2", canQuote(`${actorUri("rita")}/following`));
    expect(following.quote_approval).toEqual({ automatic: ["following"], manual: [], current_user: "automatic" });
    expect(quoteOf(await quoteBy(alice, following, "She follows me"))?.state).toBe("pending");
    expect((await read(cara, following.id)).quote_approval.current_user).toBe("denied");
    const nobody = await delivering("rita", "p3", canQuote(actorUri("rita")));
    expect(nobody.quote_approval).toEqual({ automatic: [], manual: [], current_user: "denied" });
    const silent = await delivering("rita", "p4");
    expect(silent.quote_approval).toEqual({ automatic: [], manual: [], current_user: "denied" });
    expect((await post(alice, { status: "x", quoted_status_id: silent.id })).status).toBe(403);
  });
});

describe("a quote of a local status from another server", () => {
  it("answers a QuoteRequest with an Accept and a stamp it serves, and counts and tells of the quote", async () => {
    const target = await publish(alice, "Ask me first");
    const quote = noteBy("rita", "r1", { quote: target.uri });
    remote.queued.splice(0);
    await requestOf("rita", quote, target.uri, { "@context": QUOTE_REQUEST_CONTEXT });
    const [accept, ...rest] = sentOf("Accept");
    expect(rest).toEqual([]);
    expect(accept).toMatchObject({
      inbox: `${actorUri("rita")}/inbox`,
      activity: {
        actor: alice.uri,
        to: [actorUri("rita")],
        object: { id: `${quote.id}#quote-request`, type: "QuoteRequest", object: target.uri, instrument: quote.id },
        result: expect.stringMatching(new RegExp(`^${alice.uri}/quote_authorizations/\\d+$`)),
      },
    });
    const stampUri = String(accept?.activity.result);
    expect((await localDocument(stampUri)).body).toMatchObject({
      id: stampUri,
      type: "QuoteAuthorization",
      attributedTo: alice.uri,
      interactingObject: quote.id,
      interactionTarget: target.uri,
    });
    const sentFrom = remote.requests.length;
    await drain(remote);
    expect(delivered(remote, sentFrom).find(({ activity }) => activity.type === "Accept")?.signedBy).toBe(alice.uri);

    const quoting = await cached(quote.id);
    expect(quoteOf(quoting)).toMatchObject({ state: "accepted", quoted_status: { id: target.id, quotes_count: 1 } });
    expect(await quoteIdsOf(target)).toEqual([quoting.id]);
    const quotes = (await told(alice, "quote")).filter((notification) => notification.status?.id === quoting.id);
    expect(quotes).toMatchObject([{ account: { acct: "rita@remote.example" } }]);

    remote.queued.splice(0);
    await requestOf("rita", quote, target.uri);
    expect(sentOf("Accept").map(({ activity }) => activity.result)).toEqual([stampUri]);
    expect((await read(alice, target.id)).quotes_count).toBe(1);

    remote.queued.splice(0);
    const revoked = await revoke(alice, target, quoting);
    expect(await revoked.json<Status>()).toMatchObject({ id: quoting.id, quote: { state: "revoked" } });
    expect(sentOf("Delete")).toMatchObject([
      { inbox: `${actorUri("rita")}/inbox`, activity: { actor: alice.uri, object: { id: stampUri } } },
    ]);
    expect(sentOf("Reject")).toMatchObject([
      {
        inbox: `${actorUri("rita")}/inbox`,
        activity: { actor: alice.uri, object: { id: `${quote.id}#quote-request` } },
      },
    ]);
    expect((await localDocument(stampUri)).status).toBe(404);
    expect((await read(alice, target.id)).quotes_count).toBe(0);

    remote.queued.splice(0);
    await requestOf("rita", quote, target.uri);
    expect(sentOf("Accept")).toEqual([]);
    expect(sentOf("Reject")).toHaveLength(1);
    expect((await cached(quote.id)).quote).toEqual({ state: "revoked", quoted_status: null });
  });

  it("answers with a Reject what the status's policy does not admit", async () => {
    const closed = await publish(alice, "Nobody may", { quote_approval_policy: "nobody" });
    const refused = noteBy("rita", "r2", { quote: closed.uri });
    await requestOf("rita", refused, closed.uri);
    expect(sentOf("Accept")).toEqual([]);
    expect(sentOf("Reject")).toMatchObject([
      {
        inbox: `${actorUri("rita")}/inbox`,
        activity: { actor: alice.uri, object: { id: `${refused.id}#quote-request` } },
      },
    ]);
    expect(sentOf("Reject")[0]?.activity).not.toHaveProperty("result");
    expect((await cached(refused.id)).quote).toEqual({ state: "rejected", quoted_status: null });
    expect((await read(alice, closed.id)).quotes_count).toBe(0);

    const followers = await publish(alice, "My followers may", { quote_approval_policy: "followers" });
    remote.queued.splice(0);
    const stranger = noteBy("rob", "r3", { quote: followers.uri });
    await requestOf("rob", stranger, followers.uri);
    expect(sentOf("Reject")).toHaveLength(1);
    const follower = noteBy("rita", "r4", { quote: followers.uri });
    await requestOf("rita", follower, followers.uri);
    expect(sentOf("Accept")).toHaveLength(1);
    expect(await quoteIdsOf(followers)).toEqual([(await cached(follower.id)).id]);

    remote.queued.splice(0);
    const other = await publish(alice, "Not the one quoted");
    await requestOf("rita", noteBy("rita", "r5", { quote: followers.uri }), other.uri);
    expect(sentOf("Accept")).toEqual([]);
    expect(sentOf("Reject")).toHaveLength(1);
  });
});

describe("a quote another server tells of", () => {
  it("verifies the stamp through the Queue, fetching the quoted note one hop and no further", async () => {
    const further = noteUri("rita", "v0");
    const quoted = noteBy("rita", "v1", { quote: further });
    remote.documents.set(quoted.id, { "@context": AS, ...quoted });
    const quote = noteBy("rob", "v2", { quote: quoted.id });
    const stampUri = stamp("rita", "v2", quote.id, quoted.id);
    await create("rob", { ...quote, quoteAuthorization: stampUri });
    const quoting = await cached(quote.id);
    expect(quoting.quote).toEqual({ state: "pending", quoted_status: null });
    expect(checks()).toEqual([{ kind: "verify-quote", domain: "kopje.test", statusId: quoting.id, stampUri }]);

    const fetchedFrom = remote.requests.length;
    const stream = await listen(alice, "public:remote");
    expect(await drain(remote)).toMatchObject({ retried: 0 });
    expect(updatesOf(await stream.take(1))).toMatchObject([{ id: quoting.id, quote: { state: "accepted" } }]);
    stream.ws.close();
    const fetched = remote.requests.slice(fetchedFrom).map((seen) => seen.url);
    expect(fetched).toEqual(expect.arrayContaining([quoted.id, stampUri]));
    expect(fetched).not.toContain(further);
    expect(checks()).toEqual([]);
    expect(quoteOf(await cached(quote.id))).toMatchObject({
      state: "accepted",
      quoted_status: { uri: quoted.id, quotes_count: 1, quote: { state: "pending", quoted_status_id: null } },
    });

    await inbox("rob", { id: `${stampUri}#delete-by-rob`, type: "Delete", object: stampUri });
    expect(quoteOf(await cached(quote.id))?.state).toBe("accepted");
    await inbox("rita", { id: `${stampUri}#delete`, type: "Delete", object: stampUri });
    expect((await cached(quote.id)).quote).toEqual({ state: "revoked", quoted_status: null });
    expect((await cached(quoted.id)).quotes_count).toBe(0);
  });

  it("accepts a self-quote, and an Update that brings the stamp of a quote left pending", async () => {
    const own = await delivering("rita", "s1", canQuote(actorUri("rita")));
    const selfQuote = noteBy("rita", "s2", { quote: own.uri });
    await create("rita", selfQuote);
    await drain(remote);
    expect(quoteOf(await cached(selfQuote.id))).toMatchObject({ state: "accepted", quoted_status: { id: own.id } });

    const quote = noteBy("rob", "s3", { quote: own.uri });
    await create("rob", quote);
    await drain(remote);
    expect((await cached(quote.id)).quote).toEqual({ state: "pending", quoted_status: null });
    const stampUri = stamp("rita", "s3", quote.id, own.uri);
    await inbox("rob", {
      id: `${quote.id}#updates/1`,
      type: "Update",
      object: { ...quote, quoteAuthorization: stampUri },
    });
    expect(checks()).toMatchObject([{ stampUri }]);
    await drain(remote);
    expect(quoteOf(await cached(quote.id))).toMatchObject({ state: "accepted", quoted_status: { id: own.id } });
    expect((await cached(own.uri)).quotes_count).toBe(2);
  });

  it("keeps unstamped third-party remote quotes pending, and rules Misskey quotes of a local status by its policy", async () => {
    const open = await delivering("rita", "mk-1", canQuote(PUBLIC));
    const unstampedOpen = noteBy("rob", "mk-2", { _misskey_quote: open.uri, quoteUrl: open.uri });
    await create("rob", unstampedOpen);
    await drain(remote);
    expect((await cached(unstampedOpen.id)).quote).toEqual({ state: "pending", quoted_status: null });

    const closed = await delivering("rita", "mk-3", canQuote(`${actorUri("rita")}/followers`));
    const unstamped = noteBy("rob", "mk-4", { quoteUri: closed.uri });
    await create("rob", unstamped);
    await drain(remote);
    expect((await cached(unstamped.id)).quote).toEqual({ state: "pending", quoted_status: null });

    const target = await publish(alice, "Quoted from Misskey");
    const local = noteBy("rob", "mk-5", { quoteUrl: target.uri });
    await create("rob", local);
    await drain(remote);
    const quoting = await cached(local.id);
    expect(quoteOf(quoting)).toMatchObject({ state: "accepted", quoted_status: { id: target.id, quotes_count: 1 } });
    expect(await quoteIdsOf(target)).toEqual([quoting.id]);
    const quotes = (await told(alice, "quote")).filter((notification) => notification.status?.id === quoting.id);
    expect(quotes).toMatchObject([{ account: { acct: "rob@remote.example" } }]);

    const guarded = await publish(alice, "Not for Misskey", { quote_approval_policy: "nobody" });
    const denied = noteBy("rob", "m6", { _misskey_quote: guarded.uri });
    await create("rob", denied);
    await drain(remote);
    expect((await cached(denied.id)).quote).toEqual({ state: "rejected", quoted_status: null });
    expect((await read(alice, guarded.id)).quotes_count).toBe(0);
  });
});

describe("an account of another server that is deleted", () => {
  it("takes its quotes out of the counts, and leaves a quote of its status marked deleted", async () => {
    addActor(remote, "dee");
    const target = await publish(alice, "Quoted by one who leaves");
    const theirQuote = noteBy("dee", "leaving", { quote: target.uri });
    await requestOf("dee", theirQuote, target.uri, { "@context": QUOTE_REQUEST_CONTEXT });
    expect((await cached(theirQuote.id)).quote).toMatchObject({ state: "accepted" });
    expect((await read(alice, target.id)).quotes_count).toBe(1);

    const theirs = await delivering("dee", "quoted", canQuote(PUBLIC));
    const quoting = await quoteBy(alice, theirs, "On dee's note");
    const answer = {
      id: `${quoting.uri}#quote-request`,
      type: "QuoteRequest",
      actor: alice.uri,
      object: theirs.uri,
      instrument: quoting.uri,
    };
    const stampUri = stamp("dee", "quoted", quoting.uri, theirs.uri);
    await inbox("dee", { id: `${REMOTE}/activities/dee-accepts`, type: "Accept", object: answer, result: stampUri });
    expect(await drain(remote)).toMatchObject({ retried: 0 });
    expect(quoteOf(await read(alice, quoting.id))).toMatchObject({
      state: "accepted",
      quoted_status: { id: theirs.id, quotes_count: 1 },
    });

    await inbox("dee", { id: `${REMOTE}/deletes/dee`, type: "Delete", object: actorUri("dee") });
    expect((await call(`/api/v1/statuses/${theirs.id}`, authOf(alice))).status).toBe(404);
    expect((await read(alice, target.id)).quotes_count).toBe(0);
    expect(await quoteIdsOf(target, alice)).toEqual([]);
    expect((await read(alice, quoting.id)).quote).toEqual({ state: "deleted", quoted_status: null });
    await assertStoreInvariants();
  });
});

describe("a scheduled quote", () => {
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
  const schedule = (who: Member, target: { id: string }, status: string, more: Doc = {}) =>
    post(who, { status, scheduled_at: inMinutes(6), quoted_status_id: target.id, ...more });
  const statusesOf = (who: Member) => get<Status[]>(`/api/v1/accounts/${who.id}/statuses?limit=5`, who);

  it("is checked when it is scheduled and again when it is published", async () => {
    const target = await publish(alice, "Quoted later");
    const closed = await publish(alice, "Never quoted", { quote_approval_policy: "nobody" });
    expect((await schedule(ben, closed, "Not allowed")).status).toBe(403);
    expect((await schedule(ben, { id: "1" }, "Nothing there")).status).toBe(404);
    expect((await schedule(ben, target, "No direct quotes", { visibility: "direct" })).status).toBe(422);

    const kept = await schedule(ben, target, "Published by the Cron", { quote_approval_policy: "nobody" });
    expect(kept.status).toBe(200);
    expect((await kept.json<Scheduled>()).params).toMatchObject({
      quoted_status_id: target.id,
      quote_approval_policy: "nobody",
    });
    const closing = await publish(alice, "Closed before the Cron");
    expect((await schedule(ben, closing, "Dropped by the Cron")).status).toBe(200);
    expect((await setPolicy(alice, closing, "nobody")).status).toBe(200);

    travel(7 * MINUTE);
    await runCron();
    const [published, ...earlier] = await statusesOf(ben);
    expect(published).toMatchObject({
      content: expect.stringMatching(/^<p>Published by the Cron<\/p><p class="quote-inline">RE: /),
      quote: { state: "accepted", quoted_status: { id: target.id, quotes_count: 1 } },
      quote_approval: { automatic: [] },
    });
    expect(earlier.map((status) => status.content)).not.toContainEqual(expect.stringContaining("Dropped by the Cron"));
    expect((await read(alice, closing.id)).quotes_count).toBe(0);
    expect(await get<Scheduled[]>("/api/v1/scheduled_statuses", ben)).toEqual([]);
  });
});

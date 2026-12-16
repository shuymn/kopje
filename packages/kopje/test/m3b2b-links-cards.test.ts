import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isCardCrawl } from "../src/mastodon/cards";
import { isLinkCheck } from "../src/mastodon/link-verification";
import type { Account, CredentialAccount, PreviewCard, Status } from "../src/mastodon/types";
import { PACKAGE_VERSION } from "../src/platform/package-version";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import worker from "../src/worker";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./m2a-support";
import { ORIGIN, OWNER_EMAIL } from "./support";

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "m3b2b-links-client";
const AS = "https://www.w3.org/ns/activitystreams";
const SCHEMA = { schema: "http://schema.org#", PropertyValue: "schema:PropertyValue", value: "schema:value" };
const MINUTE = 60_000;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; url: string; uri: string; token: string };
type Init = { method?: string; json?: unknown; token?: string };
type Page = { status?: number; type?: string; location?: string; body: string };
type Frame = { stream?: string[]; event?: string; payload?: string };

let remote: Remote;
let alice: Member;
let ben: Member;

const web = { pages: new Map<string, Page>(), seen: [] as Request[] };

const page = (head: string, body = "", lang = "en") =>
  `<!doctype html><html lang="${lang}"><head>${head}</head><body>${body}</body></html>`;

function serve(url: string, body: string, more: Omit<Page, "body"> = {}): void {
  web.pages.set(url, { ...more, body });
}

const fetchedBy = (url: string) => web.seen.filter((request) => request.url === url);

async function api(path: string, init: Init = {}): Promise<Response> {
  const headers = new Headers();
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
  }
  if (init.token !== undefined) {
    headers.set("authorization", `Bearer ${init.token}`);
  }
  const body = init.json === undefined ? null : JSON.stringify(init.json);
  const method = init.method ?? (body === null ? "GET" : "POST");
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body }));
}

async function ok<T>(path: string, init: Init = {}): Promise<T> {
  const response = await api(path, init);
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function member(name: string): Promise<Member> {
  const username = `m3links_${name}`;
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
  return { id, username, url: `${ORIGIN}/@${username}`, uri: `${ORIGIN}/ap/users/${username}`, token };
}

type Crawled = { acked: number; retried: number };

function queuedCrawls(): unknown[] {
  return (remote.queued.splice(0) as unknown[]).filter((body) => isLinkCheck(body) || isCardCrawl(body));
}

async function consume(bodies: unknown[]): Promise<Crawled> {
  const outcome: Crawled = { acked: 0, retried: 0 };
  const messages = bodies.map((body, index) => ({
    id: `crawl-${index}`,
    body,
    attempts: 1,
    ack: () => outcome.acked++,
    retry: () => outcome.retried++,
  }));
  await worker.queue({ messages } as unknown as MessageBatch, env);
  return outcome;
}

const crawl = () => consume(queuedCrawls());

const fieldsOf = (values: string[]) => values.map((value, index) => ({ name: `Field ${index + 1}`, value }));

const saveFields = (who: Member, values: string[], more: Doc = {}) =>
  ok<CredentialAccount>("/api/v1/accounts/update_credentials", {
    token: who.token,
    method: "PATCH",
    json: { fields_attributes: fieldsOf(values), ...more },
  });

const verifiedOf = (account: Account) => account.fields.map((field) => field.verified_at);

const publish = (who: Member, status: string, more: Doc = {}) =>
  ok<Status>("/api/v1/statuses", { token: who.token, json: { status, ...more } });
const edit = (who: Member, id: string, status: string, more: Doc = {}) =>
  ok<Status>(`/api/v1/statuses/${id}`, { token: who.token, method: "PUT", json: { status, ...more } });
const read = (who: Member, id: string) => ok<Status>(`/api/v1/statuses/${id}`, { token: who.token });

async function cardOf(who: Member, text: string): Promise<PreviewCard | null> {
  const status = await publish(who, text);
  expect(status.card).toBeNull();
  expect(await crawl()).toEqual({ acked: 1, retried: 0 });
  return (await read(who, status.id)).card;
}

async function inbox(name: string, activity: Doc): Promise<void> {
  expect((await deliverSigned(remote, name, activity)).status, String(activity.id)).toBe(202);
}

function noteBy(name: string, slug: string, content: string, more: Doc = {}): Doc {
  return {
    id: `${actorUri(name)}/statuses/${slug}`,
    type: "Note",
    attributedTo: actorUri(name),
    content,
    published: new Date().toISOString(),
    to: [PUBLIC],
    cc: [alice.uri],
    tag: [{ type: "Mention", href: alice.uri, name: `@${alice.username}@kopje.test` }],
    ...more,
  };
}

async function remoteStatus(uri: string): Promise<Status> {
  const { statuses } = await ok<{ statuses: Status[] }>(`/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`, {
    token: alice.token,
  });
  expect(statuses, uri).toHaveLength(1);
  return statuses[0] as Status;
}

async function listen(who: Member): Promise<{ ws: WebSocket; take: (count: number) => Promise<Frame[]> }> {
  const url = `${ORIGIN}/api/v1/streaming?access_token=${who.token}&stream=user`;
  const response = await exports.default.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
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

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "M3b-2b Links Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  remote = await installRemote();
  const remoteFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === REMOTE) {
      return remoteFetch(input, init);
    }
    web.seen.push(request);
    const found = web.pages.get(`${url.origin}${url.pathname}${url.search}`);
    if (found === undefined) {
      return Promise.resolve(new Response(page("<title>Not found</title>"), { status: 404 }));
    }
    const headers = new Headers({ "content-type": found.type ?? "text/html; charset=utf-8" });
    if (found.location !== undefined) {
      headers.set("location", found.location);
    }
    return Promise.resolve(new Response(found.body, { status: found.status ?? 200, headers }));
  });
  addActor(remote, "rita");
  alice = await member("alice");
  ben = await member("ben");
  remote.queued.splice(0);
});

beforeEach(() => {
  web.pages.clear();
  web.seen.splice(0);
  remote.queued.splice(0);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rel=me verification of profile links", () => {
  const SITE = "https://site.example/alice";
  const BLOG = "https://blog.example/";
  const PLAIN = "https://plain.example/";

  it("verifies each link of a local profile whose page links back to the account", async () => {
    serve(SITE, page("", `<a class="me" rel="nofollow ME" href="${alice.url}">Fediverse</a>`));
    serve(BLOG, page(`<link rel="me" href="https://KOPJE.test/ap/users/${alice.username}/">`));
    serve(PLAIN, page("", `<a rel="menu" href="${alice.url}">me</a><a rel="me" href="${ben.url}">Ben</a>`));

    const saved = await saveFields(alice, [SITE, BLOG, PLAIN, "no link at all"]);
    expect(verifiedOf(saved)).toEqual([null, null, null, null]);
    const queued = queuedCrawls();
    expect(queued).toEqual([{ kind: "verify-links", accountId: alice.id }]);

    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    const account = await ok<CredentialAccount>("/api/v1/accounts/verify_credentials", { token: alice.token });
    expect(verifiedOf(account)).toEqual([expect.stringMatching(ISO_TIME), expect.stringMatching(ISO_TIME), null, null]);
    expect(account.source.fields.map((field) => field.verified_at)).toEqual(verifiedOf(account));
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${alice.id}`))).toEqual(verifiedOf(account));
    expect(web.seen.map((request) => request.url).toSorted()).toEqual([BLOG, PLAIN, SITE]);
    for (const request of web.seen) {
      expect(request.headers.get("accept")).toBe("text/html, application/xhtml+xml");
      expect(request.headers.get("user-agent")).toBe(`Kopje/${PACKAGE_VERSION}`);
    }
  });

  it("keeps a verification while its link stays and drops it when the link changes", async () => {
    serve(SITE, page("", `<a rel="me" href="${alice.url}">Fediverse</a>`));
    await saveFields(alice, [SITE, "first"]);
    await crawl();
    const [verifiedAt] = verifiedOf(await ok<Account>(`/api/v1/accounts/${alice.id}`));
    expect(verifiedAt).toMatch(ISO_TIME);
    web.seen.splice(0);

    const renamed = await saveFields(alice, ["second", SITE], { display_name: "Alice of the links" });
    expect(renamed.fields.map((field) => [field.name, field.verified_at])).toEqual([
      ["Field 1", null],
      ["Field 2", verifiedAt],
    ]);
    expect(queuedCrawls()).toEqual([]);
    const noted = await ok<CredentialAccount>("/api/v1/accounts/update_credentials", {
      token: alice.token,
      method: "PATCH",
      json: { note: "A new note alone" },
    });
    expect(verifiedOf(noted)).toEqual([null, verifiedAt]);

    serve("https://site.example/other", page("", `<a rel="me" href="${ben.url}">Ben</a>`));
    const moved = await saveFields(alice, ["second", "https://site.example/other"]);
    expect(verifiedOf(moved)).toEqual([null, null]);
    expect(await crawl()).toEqual({ acked: 1, retried: 0 });
    expect(fetchedBy(SITE)).toEqual([]);
    expect(fetchedBy("https://site.example/other")).toHaveLength(1);
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${alice.id}`))).toEqual([null, null]);
  });

  it("verifies nothing from a page that is no HTML, is missing, or redirects off the public web", async () => {
    const backLink = page("", `<a rel="me" href="${alice.url}">Fediverse</a>`);
    serve("https://json.example/", backLink, { type: "application/json" });
    serve("https://missing.example/", backLink, { status: 404 });
    serve("https://hop.example/", "", { status: 302, location: "https://127.0.0.1/profile" });
    serve("https://127.0.0.1/profile", backLink);

    await saveFields(alice, ["https://json.example/", "https://missing.example/", "https://hop.example/"]);
    expect(await crawl()).toEqual({ acked: 1, retried: 0 });
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${alice.id}`))).toEqual([null, null, null]);
    expect(fetchedBy("https://127.0.0.1/profile")).toEqual([]);

    serve("http://plain.example/", backLink);
    serve("https://10.0.0.8/", backLink);
    serve("https://intranet/", backLink);
    await saveFields(alice, ["http://plain.example/", "https://10.0.0.8/", "https://intranet/", `see ${SITE}`]);
    expect(queuedCrawls()).toEqual([]);
    expect(await consume([{ kind: "verify-links", accountId: alice.id }])).toEqual({ acked: 1, retried: 0 });
    expect(web.seen.slice(3)).toEqual([]);
    expect(await consume([{ kind: "verify-links", accountId: "0" }])).toEqual({ acked: 1, retried: 0 });
  });

  it("marks a verified link only on the field that still names it", async () => {
    await saveFields(alice, [SITE, BLOG]);
    await saveFields(alice, ["https://site.example/renamed", BLOG]);
    const at = new Date().toISOString();
    await store().verifyLinks(alice.id, [
      { url: SITE, at },
      { url: BLOG, at },
    ]);
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${alice.id}`))).toEqual([null, at]);
  });

  it("verifies a remote actor's link and keeps it while the actor's updates keep the link", async () => {
    const field = (href: string) => ({
      type: "PropertyValue",
      name: "Site",
      value: `<a href="${href}" rel="me nofollow noopener" target="_blank">${href}</a>`,
    });
    const context = [AS, "https://w3id.org/security/v1", SCHEMA];
    const vera = addActor(remote, "vera", { "@context": context, attachment: [field("https://vera.example/")] });
    serve("https://vera.example/", page(`<link rel="me" href="${REMOTE}/@vera">`));
    serve("https://vera.example/away", page("<title>Nobody's page</title>"));

    const search = "/api/v2/search?resolve=true&type=accounts&q=@vera@remote.example";
    const [found] = (await ok<{ accounts: Account[] }>(search, { token: alice.token })).accounts;
    expect(found?.fields).toMatchObject([{ name: "Site", verified_at: null }]);
    const queued = queuedCrawls();
    expect(queued).toEqual([{ kind: "verify-links", accountId: found?.id }]);
    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    const [verifiedAt] = verifiedOf(await ok<Account>(`/api/v1/accounts/${found?.id}`));
    expect(verifiedAt).toMatch(ISO_TIME);

    const updatedAt = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
    const renamed = { ...vera, name: "Vera renamed", updated: updatedAt(1) };
    await inbox("vera", { id: `${REMOTE}/activities/vera-renamed`, type: "Update", object: renamed });
    const kept = await ok<Account>(`/api/v1/accounts/${found?.id}`);
    expect([kept.display_name, ...verifiedOf(kept)]).toEqual(["Vera renamed", verifiedAt]);
    expect(queuedCrawls()).toEqual([]);

    const moved = { ...vera, attachment: [field("https://vera.example/away")], updated: updatedAt(2) };
    await inbox("vera", { id: `${REMOTE}/activities/vera-moved`, type: "Update", object: moved });
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${found?.id}`))).toEqual([null]);
    expect(await crawl()).toEqual({ acked: 1, retried: 0 });
    expect(fetchedBy("https://vera.example/away")).toHaveLength(1);
    expect(verifiedOf(await ok<Account>(`/api/v1/accounts/${found?.id}`))).toEqual([null]);
  });
});

describe("link preview cards", () => {
  const STORY = "https://news.example/story";
  const STORY_HEAD = [
    "<title>Ignored &amp; overridden</title>",
    '<meta property="og:title" content="A story &amp; its title">',
    '<meta property="OG:Description" content="  What the story\n is about.  ">',
    '<meta property="og:site_name" content="Example News">',
    '<meta property="og:url" content="/story?ref=canonical">',
    '<meta property="og:image" content="/images/story.png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="A printing press">',
    '<meta property="article:published_time" content="2026-03-04T05:06:07+09:00">',
    '<meta name="author" content="Jo Reporter">',
    '<meta property="article:author" content="https://news.example/staff/jo">',
  ].join("");
  const STORY_CARD: PreviewCard = {
    url: "https://news.example/story?ref=canonical",
    title: "A story & its title",
    description: "What the story is about.",
    language: "en-US",
    type: "link",
    author_name: "Jo Reporter",
    author_url: "https://news.example/staff/jo",
    provider_name: "Example News",
    provider_url: "",
    html: "",
    width: 1200,
    height: 630,
    image: "https://news.example/images/story.png",
    image_description: "A printing press",
    embed_url: "",
    blurhash: null,
    published_at: "2026-03-03T20:06:07.000Z",
    authors: [{ name: "Jo Reporter", url: "https://news.example/staff/jo", account: null }],
  };

  const embedLink = (href: string) => `<link rel="alternate" type="application/json+oembed" href="${href}">`;
  function serveEmbed(url: string, embed: Doc): string {
    const endpoint = `https://embed.example/oembed?url=${encodeURIComponent(url)}`;
    serve(url, page(`<title>Page title</title>${embedLink(endpoint.replaceAll("&", "&amp;"))}`));
    serve(endpoint, JSON.stringify(embed), { type: "application/json" });
    return endpoint;
  }

  it("shows a status the OpenGraph card of its first public link, and a boost its original's card", async () => {
    serve(STORY, page(STORY_HEAD, "", "en-us"));
    const text = `@${ben.username} #news http://plain.example/x ${STORY}#top https://other.example/second`;
    const status = await publish(alice, text);
    expect(status.card).toBeNull();
    const queued = queuedCrawls();
    expect(queued).toEqual([
      { kind: "fetch-card", domain: "kopje.test", statusId: status.id, url: STORY, editedAt: null },
    ]);

    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    expect(web.seen.map((request) => [request.url, request.headers.get("user-agent")])).toEqual([
      [STORY, `Kopje/${PACKAGE_VERSION}`],
    ]);
    expect((await read(alice, status.id)).card).toEqual(STORY_CARD);
    expect((await ok<Status>(`/api/v1/statuses/${status.id}`)).card).toEqual(STORY_CARD);

    const boost = await ok<Status>(`/api/v1/statuses/${status.id}/reblog`, { token: ben.token, method: "POST" });
    expect([boost.card, boost.reblog?.card]).toEqual([null, STORY_CARD]);
    expect(queuedCrawls()).toEqual([]);
  });

  it("falls back to Twitter and plain meta tags and the page's own title", async () => {
    const head = [
      "<svg><title>An icon</title></svg>",
      "<title>\n  The page's   own title\n</title>",
      '<meta name="twitter:description" content="Told by Twitter tags">',
      '<meta name="description" content="Told by the plain tag">',
      '<meta name="twitter:site" content="@example">',
      '<meta property="og:url" content="https://elsewhere.example/phish">',
      '<meta property="og:image" content="http://plain.example/insecure.png">',
      '<meta name="twitter:image" content="https://cdn.example/secure.png">',
      '<meta name="twitter:image:alt" content="Described for Twitter">',
      '<meta property="og:image:width" content="70000">',
      '<meta property="article:published_time" content="last Tuesday">',
      '<meta name="fediverse:creator" content="@writer@social.example">',
    ].join("");
    serve("https://blog.example/post", page(head, "", "not a language"));
    expect(await cardOf(alice, "https://blog.example/post")).toEqual({
      ...STORY_CARD,
      url: "https://blog.example/post",
      title: "The page's own title",
      description: "Told by Twitter tags",
      language: null,
      author_name: "@writer@social.example",
      author_url: "",
      provider_name: "@example",
      width: 0,
      height: 0,
      image: "https://cdn.example/secure.png",
      image_description: "Described for Twitter",
      published_at: null,
      authors: [{ name: "@writer@social.example", url: "", account: null }],
    });

    serve("https://blog.example/long", page(`<title>${"t".repeat(600)}</title>`));
    expect((await cardOf(alice, "https://blog.example/long"))?.title).toBe("t".repeat(500));
    serve("https://blog.example/huge", page("<title>A huge page</title>", "x".repeat(600 * 1024)));
    expect((await cardOf(alice, "https://blog.example/huge"))?.title).toBe("A huge page");
    serve("https://blog.example/untitled", page('<meta property="og:description" content="No title">'));
    expect(await cardOf(alice, "https://blog.example/untitled")).toBeNull();
    serve("https://blog.example/data", page("<title>Not a page</title>"), { type: "application/pdf" });
    expect(await cardOf(alice, "https://blog.example/data")).toBeNull();
    expect(await cardOf(alice, "https://blog.example/gone")).toBeNull();
  });

  it("embeds the one HTTPS iframe of a video's oEmbed, rebuilt from its source and size alone", async () => {
    const url = "https://video.example/watch?v=1";
    const frame = '<iframe src="https://video.example/embed/1?a=1&amp;b=2" width="640" height="360" onload="alert(1)">';
    const endpoint = serveEmbed(url, {
      type: "video",
      title: "A video",
      author_name: "Vee Logger",
      author_url: "https://video.example/@vee",
      provider_name: "Example Video",
      provider_url: "https://video.example/",
      thumbnail_url: "https://video.example/thumbs/1.jpg",
      width: 1280,
      height: 720,
      html: `${frame}</iframe><script>alert(1)</script>`,
    });
    const card = await cardOf(alice, url);
    expect(card).toEqual({
      ...STORY_CARD,
      url,
      title: "A video",
      description: "",
      language: "en",
      type: "video",
      author_name: "Vee Logger",
      author_url: "https://video.example/@vee",
      provider_name: "Example Video",
      provider_url: "https://video.example/",
      html:
        '<iframe src="https://video.example/embed/1?a=1&amp;b=2" width="1280" height="720" ' +
        'sandbox="allow-scripts allow-same-origin allow-popups" allowfullscreen="" frameborder="0"></iframe>',
      width: 1280,
      height: 720,
      image: "https://video.example/thumbs/1.jpg",
      image_description: "",
      published_at: null,
      authors: [{ name: "Vee Logger", url: "https://video.example/@vee", account: null }],
    });
    const asked = fetchedBy(endpoint);
    expect(asked.map((request) => request.headers.get("accept"))).toEqual(["application/json"]);
  });

  it("keeps a plain link card when an oEmbed offers no safe iframe", async () => {
    const unsafe: [string, Doc][] = [
      ["a script alone", { type: "rich", html: "<script>alert(1)</script>" }],
      ["an insecure iframe", { type: "video", html: '<iframe src="http://video.example/embed/1"></iframe>' }],
      ["a script URL", { type: "video", html: '<iframe src="javascript:alert(1)"></iframe>' }],
      ["two frames", { type: "rich", html: '<iframe src="https://a.example/"></iframe><iframe src="x"></iframe>' }],
      ["an insecure photo", { type: "photo", url: "http://photos.example/full.jpg", width: 10, height: 10 }],
      ["no object", ["video"] as unknown as Doc],
    ];
    for (const [name, embed] of unsafe) {
      const url = `https://video.example/unsafe/${encodeURIComponent(name)}`;
      serveEmbed(url, embed);
      const card = await cardOf(alice, url);
      expect([card?.type, card?.html, card?.title, card?.image], name).toEqual(["link", "", "Page title", null]);
    }
    const sized = "https://video.example/unsized";
    serveEmbed(sized, { type: "rich", html: '<iframe src="https://video.example/embed/2" width="100%"></iframe>' });
    expect(await cardOf(alice, sized)).toMatchObject({ type: "video", width: 400, height: 225, title: "Page title" });
  });

  it("shows an oEmbed photo as a photo card", async () => {
    const url = "https://photos.example/p/1";
    serveEmbed(url, {
      type: "photo",
      title: "A photo",
      url: "https://photos.example/full/1.jpg",
      width: 2000,
      height: "1500",
      provider_name: "Example Photos",
    });
    expect(await cardOf(alice, url)).toMatchObject({
      type: "photo",
      title: "A photo",
      image: "https://photos.example/full/1.jpg",
      width: 2000,
      height: 1500,
      provider_name: "Example Photos",
      html: "",
    });
  });

  it("gives no card to a direct status, one with media or a poll, or one that links to this server", async () => {
    serve(STORY, page(STORY_HEAD));
    const media = await store().createMedia({
      account_id: alice.id,
      type: "image",
      mime_type: "image/png",
      storage_key: "m3links/full.png",
      preview_key: null,
      description: "",
      blurhash: null,
      meta_json: "{}",
    });
    const direct = await publish(alice, `@${ben.username} ${STORY}`, { visibility: "direct" });
    const pictured = await publish(alice, STORY, { media_ids: [media.id] });
    const polled = await publish(alice, STORY, { poll: { options: ["Yes", "No"], expires_in: 600 } });
    await publish(alice, `${ORIGIN}/@${ben.username} is here`);
    await publish(alice, "No link at all");
    expect(queuedCrawls()).toEqual([]);

    for (const status of [direct, pictured, polled]) {
      const forced = { kind: "fetch-card", domain: "kopje.test", statusId: status.id, url: STORY, editedAt: null };
      expect(await consume([forced])).toEqual({ acked: 1, retried: 0 });
      expect((await read(alice, status.id)).card).toBeNull();
    }
    const missing = { kind: "fetch-card", domain: "kopje.test", statusId: "1", url: STORY, editedAt: null };
    expect(await consume([missing])).toEqual({ acked: 1, retried: 0 });
  });

  it("keeps the card while an edit keeps the link, and fetches anew for another link", async () => {
    const SECOND = "https://news.example/second";
    serve(STORY, page(STORY_HEAD));
    serve(SECOND, page("<title>The second story</title>"));
    const status = await publish(alice, `First ${STORY}`);
    await crawl();

    const reworded = await edit(alice, status.id, `Reworded ${STORY}`);
    expect(reworded.card?.title).toBe(STORY_CARD.title);
    expect(queuedCrawls()).toEqual([]);

    const relinked = await edit(alice, status.id, `Now ${SECOND}`);
    expect(relinked.card).toBeNull();
    const editedAt = Date.parse(relinked.edited_at ?? "");
    const queued = queuedCrawls();
    expect(queued).toEqual([{ kind: "fetch-card", domain: "kopje.test", statusId: status.id, url: SECOND, editedAt }]);
    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    expect((await read(alice, status.id)).card?.title).toBe("The second story");

    const polled = await edit(alice, status.id, `Now ${SECOND}`, { poll: { options: ["Yes", "No"], expires_in: 600 } });
    expect(polled.card).toBeNull();
    expect(queuedCrawls()).toEqual([]);

    const other = await publish(alice, `Another ${STORY}`);
    await crawl();
    const unlinked = await edit(alice, other.id, "No link any more");
    expect(unlinked.card).toBeNull();
    expect(queuedCrawls()).toEqual([]);
  });

  it("drops a card fetched for a version the status no longer has", async () => {
    const SECOND = "https://news.example/second";
    serve(STORY, page(STORY_HEAD));
    serve(SECOND, page("<title>The second story</title>"));
    const status = await publish(alice, `First ${STORY}`);
    const stale = queuedCrawls();
    await edit(alice, status.id, `Then ${SECOND}`);
    const fresh = queuedCrawls();

    expect(await consume(stale)).toEqual({ acked: 1, retried: 0 });
    expect((await read(alice, status.id)).card).toBeNull();
    expect(await consume(fresh)).toEqual({ acked: 1, retried: 0 });
    expect((await read(alice, status.id)).card?.title).toBe("The second story");
  });

  it("fetches the card of a scheduled status once the Cron publishes it", async () => {
    serve(STORY, page(STORY_HEAD, "", "en-us"));
    const scheduledAt = new Date(Date.now() + 6 * MINUTE).toISOString();
    await publish(alice, `Later ${STORY}`, { scheduled_at: scheduledAt });
    expect(queuedCrawls()).toEqual([]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 7 * MINUTE);
    await worker.scheduled({} as ScheduledController, env);
    const queued = queuedCrawls();
    expect(queued).toMatchObject([{ kind: "fetch-card", url: STORY, editedAt: null }]);
    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    const { statusId } = queued[0] as { statusId: string };
    expect(await read(alice, statusId)).toMatchObject({ content: expect.stringContaining("Later"), card: STORY_CARD });
  });

  it("shows another server's note the card of its first link that is no mention or hashtag", async () => {
    const SECOND = "https://news.example/second";
    serve(STORY, page(STORY_HEAD));
    serve(SECOND, page("<title>The second story</title>"));
    const linking = (href: string) =>
      `<p><a href="${alice.url}" class="u-url mention">@alice</a> ` +
      `<a href="${REMOTE}/tags/news" class="mention hashtag" rel="tag">#news</a> <a href="${href}">a story</a></p>`;
    const note = noteBy("rita", "linked", linking(STORY));
    await inbox("rita", { id: `${String(note.id)}/create`, type: "Create", object: note });
    const stored = await remoteStatus(String(note.id));
    expect(stored.card).toBeNull();
    const queued = queuedCrawls();
    expect(queued).toEqual([
      { kind: "fetch-card", domain: "kopje.test", statusId: stored.id, url: STORY, editedAt: null },
    ]);
    expect(await consume(queued)).toEqual({ acked: 1, retried: 0 });
    expect((await remoteStatus(String(note.id))).card).toEqual({ ...STORY_CARD, language: "en" });

    const updated = new Date(Date.now() + MINUTE).toISOString();
    const edited = { ...note, content: linking(SECOND), updated };
    await inbox("rita", { id: `${String(note.id)}/update`, type: "Update", object: edited });
    expect((await remoteStatus(String(note.id))).card).toBeNull();
    expect(await crawl()).toEqual({ acked: 1, retried: 0 });
    expect((await remoteStatus(String(note.id))).card?.title).toBe("The second story");

    const image = { type: "Document", mediaType: "image/png", url: `${REMOTE}/media/1.png` };
    const pictured = noteBy("rita", "pictured", linking(STORY), { attachment: [image] });
    await inbox("rita", { id: `${String(pictured.id)}/create`, type: "Create", object: pictured });
    expect((await remoteStatus(String(pictured.id))).media_attachments).toHaveLength(1);
    expect(queuedCrawls()).toEqual([]);
  });

  it("tells the streams of a status again once its card is attached", async () => {
    serve(STORY, page(STORY_HEAD));
    const socket = await listen(alice);
    try {
      const status = await publish(alice, `Live ${STORY}`);
      const [created] = await socket.take(1);
      expect([created?.event, (JSON.parse(created?.payload ?? "{}") as Status).card]).toEqual(["update", null]);

      expect(await crawl()).toEqual({ acked: 1, retried: 0 });
      const [updated] = await socket.take(1);
      const told = JSON.parse(updated?.payload ?? "{}") as Status;
      expect([updated?.event, updated?.stream, told.id, told.card?.title]).toEqual([
        "status.update",
        ["user"],
        status.id,
        STORY_CARD.title,
      ]);
    } finally {
      socket.ws.close(1000);
    }
  });
});

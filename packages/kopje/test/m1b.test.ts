import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { cursorId } from "../src/core/timeline";
import { canView } from "../src/core/visibility";
import { parseStatusText, statusHtml, statusLength } from "../src/mastodon/text";
import type { Status, StatusEdit } from "../src/mastodon/types";
import { publicHostname } from "../src/platform/http-url";
import { sanitizeStoredHtml } from "../src/security/html";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { call, type Jar, ORIGIN, OWNER_EMAIL } from "./support";

// M1b end to end on the one CoreStore an install has: the status text formatter, the status and timeline endpoints,
// and the public pages an anonymous viewer reads.

const store = () => env.STORE.getByName("store");
const KEY = { wrapped_privkey: "wrapped", pubkey_pem: "pem" };
const CLIENT_ID = "m1b-client";

type Member = { id: string; username: string; token: string; readOnly: string; jar: Jar };

let alice: Member;
let bob: Member;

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

// A local account as an invitation and a first sign-in make it, with a web session and two tokens.
async function member(username: string): Promise<Member> {
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = randomToken();
  const signedIn = await store().signIn(
    email,
    { token_hash: await sha256Hex(session), expires_at: Date.now() + 3_600_000 },
    KEY,
  );
  expect(signedIn).toBe(true);
  const id = (await store().account("username", username))?.id ?? "";
  return {
    id,
    username,
    token: await tokenFor(id, "read write"),
    readOnly: await tokenFor(id, "read"),
    jar: new Map([["__Host-kopje_session", session]]),
  };
}

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...KEY, username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "M1b Client",
    website: "https://client.example",
    redirect_uris_json: "[]",
    scopes: "read write",
    created_at: Date.now(),
  });
  alice = await member("m1b_alice");
  bob = await member("m1b_bob");
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type PostFields = Record<string, string | boolean>;

function post(who: Member, fields: PostFields, headers: Record<string, string> = {}): Promise<Response> {
  return call("/api/v1/statuses", { json: fields, headers: { ...bearer(who.token), ...headers } });
}

async function posted(who: Member, fields: PostFields): Promise<Status> {
  const response = await post(who, fields);
  expect(response.status).toBe(200);
  return response.json<Status>();
}

function get(path: string, who?: Member): Promise<Response> {
  return call(path, who === undefined ? {} : { headers: bearer(who.token) });
}

async function statusOf(id: string, who?: Member): Promise<Status> {
  return (await get(`/api/v1/statuses/${id}`, who)).json<Status>();
}

async function idsOf(path: string, who?: Member): Promise<string[]> {
  const response = await get(path, who);
  expect(response.status).toBe(200);
  return (await response.json<Status[]>()).map((status) => status.id);
}

const robotsOf = (html: string) => /<meta name="robots" content="([^"]+)"/.exec(html)?.[1] ?? null;

describe("status text", () => {
  const render = (text: string) =>
    statusHtml(parseStatusText(text), {
      domain: "kopje.test",
      mention: ({ username, domain }) =>
        username === "bob" && domain === null ? { url: "https://kopje.test/@bob", username: "bob" } : undefined,
    });

  it("counts a URL as 23 characters and a remote mention as its @user, in code points", () => {
    const length = (text: string, spoiler = "") => statusLength(parseStatusText(text), spoiler);
    expect(length("héllo 👋")).toBe(7);
    expect(length(`see https://example.com/${"a".repeat(200)} now`)).toBe(4 + 23 + 4);
    expect(length("hi @user@a-very-long-domain.example!")).toBe("hi @user!".length);
    expect(length("text", "wärning")).toBe(11);
  });

  it("renders paragraphs, links, hashtags and known mentions as HTML the sanitizer keeps", () => {
    const html = render("Hi @bob and @nobody\nsee https://example.com/a?b=1&c=2 <b>\n\n#Walks #walks");
    expect(html).toBe(
      '<p>Hi <span class="h-card" translate="no"><a href="https://kopje.test/@bob" class="u-url mention">@<span>bob</span></a></span> and @nobody<br>' +
        'see <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="nofollow noopener" translate="no">' +
        '<span class="invisible">https://</span><span class="">example.com/a?b=1&amp;c=2</span><span class="invisible"></span></a> &lt;b&gt;</p>' +
        '<p><a href="https://kopje.test/tags/walks" class="mention hashtag" rel="tag">#<span>Walks</span></a> ' +
        '<a href="https://kopje.test/tags/walks" class="mention hashtag" rel="tag">#<span>walks</span></a></p>',
    );
    const kept = sanitizeStoredHtml(html);
    expect(kept).toContain('<span class="h-card" translate="no"><a href="https://kopje.test/@bob"');
    expect(kept).toContain('class="mention hashtag"');
    expect(kept).toContain('<span class="invisible">https://</span>');
    expect(kept).toContain("&lt;b&gt;");
    expect(parseStatusText("#Walks #walks #WALKS").tags).toEqual(["walks"]);
    expect(parseStatusText("#123 #123_ #_12 #__ #1_2 #walks・2026・").tags).toEqual(["1_2", "walks・2026"]);
    expect(parseStatusText(`#${"1".repeat(5000)} @${"a".repeat(5000)}!`).tags).toEqual([]);
    expect(render(`https://example.com/${"p".repeat(40)}`)).toContain('<span class="ellipsis">');
  });

  it("orders cursors as the ids order, reads visibility in one place, and names a server by a public hostname", () => {
    expect(cursorId("9")).toBe("000000000000000009");
    expect(cursorId("123456789012345678")).toBe("123456789012345678");
    expect(cursorId("9".repeat(19))).toBe("9".repeat(18));
    expect([cursorId("abc"), cursorId(""), cursorId(undefined), cursorId("1".repeat(20))]).toEqual([
      null,
      null,
      null,
      null,
    ]);
    const direct = { visibility: "direct", account_id: "1", mentions_json: '[{"id":"2"}]' } as const;
    expect([canView(direct, "1"), canView(direct, "2"), canView(direct, "3"), canView(direct, null)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(canView({ ...direct, visibility: "private" }, "2")).toBe(false);
    expect(canView({ ...direct, visibility: "unlisted" }, null)).toBe(true);
    expect(publicHostname(" Mastodon.Example ")).toBe("mastodon.example");
    for (const refused of [
      "127.0.0.1",
      "[::1]",
      "localhost",
      "intranet",
      "u:p@evil.example",
      "evil.example/x",
      "a b",
    ]) {
      expect(publicHostname(refused)).toBeNull();
    }
  });
});

describe("POST /api/v1/statuses", () => {
  it("creates a public status with the account's defaults, its links and its app", async () => {
    const before = (await (await call("/api/v1/instance")).json<{ stats: { status_count: number } }>()).stats;
    const status = await posted(alice, { status: "Hello #Kopje from @m1b_bob and @M1B_ALICE@kopje.test, @nobody" });
    expect(status).toMatchObject({
      visibility: "public",
      sensitive: false,
      spoiler_text: "",
      language: null,
      in_reply_to_id: null,
      uri: `${ORIGIN}/ap/users/m1b_alice/statuses/${status.id}`,
      url: `${ORIGIN}/@m1b_alice/${status.id}`,
      replies_count: 0,
      edited_at: null,
      reblog: null,
      quote: null,
      card: null,
      poll: null,
      media_attachments: [],
      application: { name: "M1b Client", website: "https://client.example" },
      tags: [{ name: "kopje", url: `${ORIGIN}/tags/kopje` }],
      quote_approval: { automatic: ["public"], manual: [], current_user: "automatic" },
      favourited: false,
      account: { id: alice.id, acct: "m1b_alice", statuses_count: 1 },
    });
    expect(status.mentions.map((mention) => mention.acct).toSorted()).toEqual(["m1b_alice", "m1b_bob"]);
    expect(status.content).toContain(`<a href="${ORIGIN}/@m1b_bob" class="u-url mention">@<span>m1b_bob</span></a>`);
    expect(status.content).toContain(`<a href="${ORIGIN}/tags/kopje" class="mention hashtag" rel="tag">`);
    expect(status.content).toContain(", @nobody</p>");
    expect(status.account.last_status_at).toBe(status.created_at.slice(0, 10));

    const after = (await (await call("/api/v1/instance")).json<{ stats: { status_count: number } }>()).stats;
    expect(after.status_count).toBe(before.status_count + 1);
  });

  it("takes a form body, a content warning, a visibility and a language", async () => {
    const response = await call("/api/v1/statuses", {
      form: { status: "Behind a warning", spoiler_text: "Spoilers", visibility: "unlisted", language: "ja" },
      headers: bearer(alice.token),
    });
    expect(await response.json()).toMatchObject({
      spoiler_text: "Spoilers",
      sensitive: true,
      visibility: "unlisted",
      language: "ja",
    });
    expect(await posted(alice, { status: "Sensitive", sensitive: true, language: "not a code" })).toMatchObject({
      sensitive: true,
      language: null,
    });
  });

  it("refuses a missing token, a read-only token and invalid fields", async () => {
    expect((await call("/api/v1/statuses", { json: { status: "x" } })).status).toBe(401);
    const readOnly = await call("/api/v1/statuses", { json: { status: "x" }, headers: bearer(alice.readOnly) });
    expect(readOnly.status).toBe(403);
    const blank = await post(alice, { status: "  \n " });
    expect(blank.status).toBe(422);
    expect(await blank.json()).toEqual({ error: "Validation failed: Text can't be blank" });
    const visibility = await post(alice, { status: "x", visibility: "limited" });
    expect(visibility.status).toBe(422);
  });

  it("holds a status to 500 characters, a URL counting as 23", async () => {
    const url = `https://example.com/${"p".repeat(300)}`;
    const fits = `${"a".repeat(476)} ${url}`;
    expect((await post(alice, { status: fits, visibility: "direct" })).status).toBe(200);
    const over = await post(alice, { status: `${fits}!`, visibility: "direct" });
    expect(over.status).toBe(422);
    expect(await over.json()).toEqual({ error: "Validation failed: Text character limit of 500 exceeded" });
    const warned = await post(alice, { status: "a".repeat(496), spoiler_text: "12345", visibility: "direct" });
    expect(warned.status).toBe(422);
    expect((await post(alice, { status: "a".repeat(20_000), visibility: "direct" })).status).toBe(422);
  });

  it("answers a repeated Idempotency-Key with the first status", async () => {
    const count = async () => (await store().account("id", alice.id))?.statuses_count;
    const before = await count();
    const first = await post(alice, { status: "Once" }, { "idempotency-key": "key-1" });
    const again = await post(alice, { status: "Once" }, { "idempotency-key": "key-1" });
    const other = await post(alice, { status: "Once" }, { "idempotency-key": "key-2" });
    const sameKeyOtherAccount = await post(bob, { status: "Once" }, { "idempotency-key": "key-1" });
    const firstId = (await first.json<Status>()).id;
    expect((await again.json<Status>()).id).toBe(firstId);
    expect((await other.json<Status>()).id).not.toBe(firstId);
    expect((await sameKeyOtherAccount.json<Status>()).account.id).toBe(bob.id);
    expect(await count()).toBe((before ?? 0) + 2);
  });

  it("threads a reply the author may read and counts public replies on the parent", async () => {
    const parent = await posted(alice, { status: "A question" });
    const hidden = await posted(alice, { status: "Followers only", visibility: "private" });
    const reply = await posted(bob, { status: "An answer", in_reply_to_id: parent.id });
    expect(reply).toMatchObject({ in_reply_to_id: parent.id, in_reply_to_account_id: alice.id });
    await posted(bob, { status: "A whisper", in_reply_to_id: parent.id, visibility: "direct" });
    expect((await statusOf(parent.id)).replies_count).toBe(1);

    expect((await post(bob, { status: "x", in_reply_to_id: hidden.id })).status).toBe(404);
    expect((await post(bob, { status: "x", in_reply_to_id: "1" })).status).toBe(404);
    expect((await post(bob, { status: "x", in_reply_to_id: "nope" })).status).toBe(404);
    expect((await post(alice, { status: "To myself", in_reply_to_id: hidden.id, visibility: "private" })).status).toBe(
      200,
    );
  });
});

describe("reading, editing and deleting a status", () => {
  it("shows a status only to those its visibility admits", async () => {
    const unlisted = await posted(alice, { status: "Unlisted", visibility: "unlisted" });
    const hidden = await posted(alice, { status: "Private", visibility: "private" });
    const direct = await posted(alice, { status: "For @m1b_bob only", visibility: "direct" });
    const note = await posted(alice, { status: "A note to self", visibility: "direct" });

    expect((await get(`/api/v1/statuses/${unlisted.id}`)).status).toBe(200);
    expect(await statusOf(unlisted.id)).not.toHaveProperty("favourited");
    for (const [status, viewer, expected] of [
      [hidden, undefined, 404],
      [hidden, bob, 404],
      [hidden, alice, 200],
      [direct, undefined, 404],
      [direct, bob, 200],
      [direct, alice, 200],
      [note, bob, 404],
    ] as const) {
      expect((await get(`/api/v1/statuses/${status.id}`, viewer)).status).toBe(expected);
      expect((await get(`/api/v1/statuses/${status.id}/context`, viewer)).status).toBe(expected);
      expect((await get(`/api/v1/statuses/${status.id}/history`, viewer)).status).toBe(expected);
    }
    expect(hidden.quote_approval).toEqual({ automatic: [], manual: [], current_user: "automatic" });
    expect((await statusOf(direct.id, bob)).quote_approval.current_user).toBe("denied");
    expect((await call(`/api/v1/statuses/${unlisted.id}`, { headers: bearer("not-a-token") })).status).toBe(401);
    const appToken = randomToken();
    await store().createToken({
      token_hash: await sha256Hex(appToken),
      client_id: CLIENT_ID,
      account_id: null,
      scopes: "read",
      created_at: Date.now(),
    });
    expect((await call(`/api/v1/statuses/${unlisted.id}`, { headers: bearer(appToken) })).status).toBe(200);
    expect((await call(`/api/v1/statuses/${hidden.id}`, { headers: bearer(appToken) })).status).toBe(404);
    expect((await call("/api/v1/timelines/home", { headers: bearer(appToken) })).status).toBe(403);
    expect((await get("/api/v1/statuses/1")).status).toBe(404);
  });

  it("edits a status, keeps every version and gives its source", async () => {
    const original = await posted(alice, { status: "First draft #drafts" });
    const put = (who: Member, fields: PostFields) =>
      call(`/api/v1/statuses/${original.id}`, { method: "PUT", json: fields, headers: bearer(who.token) });

    expect((await put(bob, { status: "Mine now" })).status).toBe(403);
    expect((await put(alice, { status: " " })).status).toBe(422);
    expect(
      (await call("/api/v1/statuses/1", { method: "PUT", json: { status: "x" }, headers: bearer(alice.token) })).status,
    ).toBe(404);

    const edited = await (await put(alice, { status: "Final text #finals", spoiler_text: "Edited" })).json<Status>();
    expect(edited).toMatchObject({ id: original.id, spoiler_text: "Edited", sensitive: true });
    expect(edited.edited_at).not.toBeNull();
    expect(edited.tags.map((tag) => tag.name)).toEqual(["finals"]);
    expect(await idsOf("/api/v1/timelines/tag/drafts")).not.toContain(original.id);
    expect(await idsOf("/api/v1/timelines/tag/Finals")).toContain(original.id);

    expect(await (await put(alice, { status: "Final text #finals", spoiler_text: "" })).json()).toMatchObject({
      spoiler_text: "",
      sensitive: false,
    });
    await put(alice, { status: "Final text #finals", spoiler_text: "Edited" });

    // The same text again is no new version.
    await put(alice, { status: "Final text #finals", language: "en" });
    const history = await (await get(`/api/v1/statuses/${original.id}/history`)).json<StatusEdit[]>();
    expect(history.map((version) => [version.spoiler_text, version.sensitive])).toEqual([
      ["", false],
      ["Edited", true],
      ["", false],
      ["Edited", true],
    ]);
    expect(history[0]).toMatchObject({ content: original.content, created_at: original.created_at });
    expect(history[3]?.account.id).toBe(alice.id);
    expect((await statusOf(original.id)).language).toBe("en");

    const source = await get(`/api/v1/statuses/${original.id}/source`, alice);
    expect(await source.json()).toEqual({ id: original.id, text: "Final text #finals", spoiler_text: "Edited" });
    expect((await get(`/api/v1/statuses/${original.id}/source`)).status).toBe(401);
  });

  it("deletes a status with its counters and gives back its text", async () => {
    const parent = await posted(alice, { status: "A parent" });
    const reply = await posted(alice, { status: "A reply to delete", in_reply_to_id: parent.id });
    const child = await posted(bob, { status: "A reply that stays", in_reply_to_id: reply.id });
    const count = async () => (await store().account("id", alice.id))?.statuses_count ?? 0;
    const before = await count();
    const remove = (who: Member, id: string) =>
      call(`/api/v1/statuses/${id}`, { method: "DELETE", headers: bearer(who.token) });

    expect((await remove(bob, reply.id)).status).toBe(403);
    expect((await call(`/api/v1/statuses/${reply.id}`, { method: "DELETE" })).status).toBe(401);
    const deleted = await remove(alice, reply.id);
    expect(deleted.status).toBe(200);
    const body = await deleted.json<Status>();
    expect(body).toMatchObject({ id: reply.id, text: "A reply to delete" });
    expect(body).not.toHaveProperty("content");

    expect((await get(`/api/v1/statuses/${reply.id}`, alice)).status).toBe(404);
    expect((await remove(alice, reply.id)).status).toBe(404);
    expect(await count()).toBe(before - 1);
    expect((await statusOf(parent.id)).replies_count).toBe(0);
    expect(await statusOf(child.id)).toMatchObject({ in_reply_to_id: null, in_reply_to_account_id: alice.id });
  });

  it("walks a thread's ancestors and descendants in the order written", async () => {
    const root = await posted(alice, { status: "Root" });
    const middle = await posted(bob, { status: "Middle", in_reply_to_id: root.id });
    const leaf = await posted(alice, { status: "Leaf", in_reply_to_id: middle.id });
    const aside = await posted(alice, { status: "Aside", in_reply_to_id: middle.id, visibility: "private" });
    type Context = { ancestors: Status[]; descendants: Status[] };
    const context = async (id: string, who?: Member) => {
      const { ancestors, descendants } = await (await get(`/api/v1/statuses/${id}/context`, who)).json<Context>();
      return { ancestors: ancestors.map((status) => status.id), descendants: descendants.map((status) => status.id) };
    };
    expect(await context(middle.id)).toEqual({ ancestors: [root.id], descendants: [leaf.id] });
    expect(await context(root.id, alice)).toEqual({ ancestors: [], descendants: [middle.id, leaf.id, aside.id] });
    expect(await context(leaf.id)).toEqual({ ancestors: [root.id, middle.id], descendants: [] });
  });
});

describe("timelines", () => {
  let carol: Member;
  const listed: string[] = [];
  let unlisted = "";
  let hidden = "";
  let direct = "";
  let reply = "";

  beforeAll(async () => {
    carol = await member("m1b_carol");
    for (const text of ["One #m1btag", "Two", "Three #M1bTag", "Four", "Five"]) {
      listed.unshift((await posted(carol, { status: text })).id);
    }
    unlisted = (await posted(carol, { status: "Unlisted #m1btag", visibility: "unlisted" })).id;
    hidden = (await posted(carol, { status: "Private", visibility: "private" })).id;
    direct = (await posted(carol, { status: "Direct", visibility: "direct" })).id;
    const theirs = await posted(bob, { status: "Bob's post" });
    reply = (await posted(carol, { status: "A reply to Bob", in_reply_to_id: theirs.id })).id;
  });

  it("gives the home timeline its account's own statuses and requires a token", async () => {
    expect(await idsOf("/api/v1/timelines/home", carol)).toEqual([reply, direct, hidden, unlisted, ...listed]);
    expect(await idsOf("/api/v1/timelines/home?exclude_replies=true&limit=3", carol)).toEqual([
      direct,
      hidden,
      unlisted,
    ]);
    expect(await idsOf("/api/v1/timelines/home?only_media=true", carol)).toEqual([]);
    expect((await get("/api/v1/timelines/home")).status).toBe(401);
  });

  it("lists only public statuses on the public and hashtag timelines", async () => {
    const everyone = await idsOf("/api/v1/timelines/public?limit=40");
    for (const id of [unlisted, hidden, direct]) {
      expect(everyone).not.toContain(id);
    }
    expect(everyone.filter((id) => listed.includes(id))).toEqual(listed);
    expect(await idsOf("/api/v1/timelines/public?limit=40&local=true", carol)).toEqual(everyone);
    expect(await idsOf("/api/v1/timelines/public?remote=true")).toEqual([]);
    expect(await idsOf("/api/v1/timelines/tag/M1BTAG")).toEqual([listed[2], listed[4]]);
    expect(await idsOf("/api/v1/timelines/tag/m1btag?remote=true")).toEqual([]);
  });

  it("pages with max_id, min_id and since_id and names both neighbours in Link", async () => {
    const base = `/api/v1/accounts/${carol.id}/statuses?exclude_replies=true`;
    const first = await get(`${base}&limit=2`);
    expect((await first.json<Status[]>()).map((status) => status.id)).toEqual([unlisted, listed[0]]);
    expect(first.headers.get("link")).toBe(
      `<${ORIGIN}${base}&limit=2&max_id=${listed[0]}>; rel="next", <${ORIGIN}${base}&limit=2&min_id=${unlisted}>; rel="prev"`,
    );
    expect(await idsOf(`${base}&limit=2&max_id=${listed[0]}`)).toEqual([listed[1], listed[2]]);
    expect(await idsOf(`${base}&limit=2&min_id=${listed[3]}`)).toEqual([listed[1], listed[2]]);
    expect(await idsOf(`${base}&limit=2&since_id=${listed[3]}`)).toEqual([unlisted, listed[0]]);
    expect(await idsOf(`${base}&limit=2&max_id=1`)).toEqual([]);
    const empty = await get(`${base}&max_id=1`);
    expect(empty.headers.get("link")).toBeNull();
  });

  it("lists an account's statuses by who reads them", async () => {
    const path = `/api/v1/accounts/${carol.id}/statuses`;
    expect(await idsOf(path)).toEqual([reply, unlisted, ...listed]);
    expect(await idsOf(path, bob)).toEqual([reply, unlisted, ...listed]);
    expect(await idsOf(path, carol)).toEqual([reply, hidden, unlisted, ...listed]);
    expect(await idsOf(`${path}?tagged=m1btag`)).toEqual([unlisted, listed[2], listed[4]]);
    expect(await idsOf(`${path}?pinned=true`)).toEqual([]);
    expect(await idsOf(`${path}?only_media=1`)).toEqual([]);
    expect((await get("/api/v1/accounts/1/statuses")).status).toBe(404);
  });
});

describe("public pages", () => {
  let dana: Member;
  let first: Status;
  let edited: Status;
  let hidden: Status;
  let reply: Status;
  const replies: string[] = [];

  beforeAll(async () => {
    dana = await member("m1b_dana");
    first = await posted(dana, { status: "First post by Dana #m1bwalks" });
    hidden = await posted(dana, { status: "Dana private words #m1bwalks", visibility: "private" });
    await posted(dana, { status: "Dana direct words", visibility: "direct" });
    await posted(dana, { status: "Unlisted post by Dana #m1bwalks", visibility: "unlisted" });
    const theirs = await posted(bob, { status: "Bob asks Dana" });
    reply = await posted(dana, { status: "Dana answers Bob", in_reply_to_id: theirs.id });
    for (const text of ["Bob answers the first", "Bob answers again"]) {
      replies.push((await posted(bob, { status: text, in_reply_to_id: first.id })).id);
    }
    edited = await posted(dana, { status: "Before the edit" });
    await call(`/api/v1/statuses/${edited.id}`, {
      method: "PUT",
      json: { status: "After the edit" },
      headers: bearer(dana.token),
    });
  });

  it("serves a profile to an anonymous viewer, whatever session the browser holds", async () => {
    const page = await call("/@m1b_dana");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("public, max-age=60");
    expect(page.headers.get("content-security-policy")).toMatch(/script-src https:\/\/kopje\.test\/assets\/kopje\./);
    const html = await page.text();
    expect(html).toContain("First post by Dana");
    expect(html).toContain("Unlisted post by Dana");
    expect(html).toContain("After the edit");
    expect(html).toContain(
      `<link rel="alternate" type="application/activity+json" href="${ORIGIN}/ap/users/m1b_dana"/>`,
    );
    expect(html).toMatch(/<script defer="" src="\/assets\/kopje\.[0-9a-f]+\.js">/);
    expect(robotsOf(html)).toBeNull();

    const signedIn = await (await call("/@m1b_dana/with_replies", { jar: dana.jar })).text();
    for (const text of [html, signedIn]) {
      expect(text).not.toContain("private words");
      expect(text).not.toContain("direct words");
    }
    expect(html).not.toContain("Dana answers Bob");
    expect(signedIn).toContain("Dana answers Bob");
    expect(signedIn).toContain(`href="/@m1b_bob/${reply.in_reply_to_id ?? ""}"`);
  });

  it("serves the other profile tabs and the follow lists", async () => {
    const media = await (await call("/@m1b_dana/media")).text();
    expect(media).toContain("No posts yet.");
    const tagged = await (await call("/@m1b_dana/tagged/M1bWalks")).text();
    expect(tagged).toContain("<h2>#m1bwalks</h2>");
    expect(tagged).toContain("Unlisted post by Dana");
    expect(tagged).not.toContain("private words");
    expect(tagged).not.toContain("After the edit");
    expect((await call("/@m1b_dana/tagged/not%20a%20tag")).status).toBe(404);

    const featured = await call("/@m1b_dana/featured");
    expect(featured.status).toBe(200);
    expect(featured.headers.get("content-security-policy")).not.toContain("script-src");
    expect(await featured.text()).toContain("No hashtags yet.");

    const followers = await call("/@m1b_dana/followers");
    expect(followers.headers.get("content-security-policy")).not.toContain("script-src");
    const list = await followers.text();
    expect(robotsOf(list)).toBe("noindex");
    expect(list).toContain("No followers yet.");
    await store().updateProfile(dana.id, { hide_collections: 1 });
    expect(await (await call("/@m1b_dana/following")).text()).toContain("hides this list.");
    await store().updateProfile(dana.id, { hide_collections: 0 });
  });

  it("answers robots as Mastodon does at the same URL", async () => {
    const robots = async (path: string) => {
      const response = await call(path);
      return [response.status, robotsOf(await response.text())];
    };
    expect(await robots(`/@m1b_dana?max_id=${first.id}`)).toEqual([200, "noindex, follow"]);
    expect(await robots("/@m1b_dana@kopje.test")).toEqual([200, "noindex"]);
    expect(await robots("/@m1b_dana@remote.example")).toEqual([404, "noindex"]);
    expect(await robots("/@m1b_nobody")).toEqual([404, null]);
    expect(await robots("/@m1b_nobody/with_replies")).toEqual([404, null]);
    expect(await robots(`/@m1b_dana/${first.id}`)).toEqual([200, null]);
    expect(await robots(`/@m1b_dana/${first.id}?min_id=1`)).toEqual([200, "noindex, follow"]);
    expect(await robots(`/@m1b_dana/${first.id}/reblogs`)).toEqual([200, "noindex"]);
    expect(await robots(`/@m1b_dana/${first.id}/favourites`)).toEqual([200, "noindex"]);
    expect(await robots(`/@m1b_dana/${first.id}/quotes`)).toEqual([200, "noindex"]);
    expect(await robots(`/@m1b_dana/${hidden.id}/reblogs`)).toEqual([404, "noindex"]);
    expect(await robots(`/@m1b_dana/${hidden.id}`)).toEqual([404, null]);
    expect(await robots("/@m1b_dana/nothing/here/at/all")).toEqual([404, "noindex"]);
    expect(await robots("/tags/m1bwalks")).toEqual([200, "noindex"]);
    expect(await robots("/tags/not%20a%20tag")).toEqual([404, null]);
    const missing = await call("/@m1b_nobody");
    expect(await missing.text()).toContain('href="/about"');
  });

  it("offers an older page only when a post lies past the page", async () => {
    const erin = await member("m1b_erin");
    const ids: string[] = [];
    for (let index = 0; index < 20; index++) {
      ids.push((await posted(erin, { status: `Erin post ${index}` })).id);
    }
    expect(await (await call("/@m1b_erin")).text()).not.toContain("max_id=");
    await posted(erin, { status: "Erin post 20" });
    const firstPage = await (await call("/@m1b_erin")).text();
    expect(firstPage).toContain(`href="/@m1b_erin?max_id=${ids[1]}" aria-label="Older posts" rel="next"`);
    expect(firstPage).not.toContain("Erin post 0<");
    const older = await (await call(`/@m1b_erin?max_id=${ids[1]}`)).text();
    expect(older).toContain("Erin post 0<");
    expect(older).toContain(`href="/@m1b_erin?min_id=${ids[0]}" aria-label="Newer posts" rel="prev"`);
    expect(older).not.toContain("max_id=");
    const newer = await (await call(`/@m1b_erin?min_id=${ids[0]}`)).text();
    expect(newer).toContain("Erin post 20<");
    expect(newer).toContain(`href="/@m1b_erin?max_id=${ids[1]}" aria-label="Older posts" rel="next"`);
    expect(newer).not.toContain("min_id=");
  });

  it("serves a status with its thread, its history and its embed code", async () => {
    const page = await call(`/@m1b_dana/${first.id}`, { jar: dana.jar });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/@m1b_dana/${first.id}"/>`);
    expect(html).toContain(`/api/oembed?format=json&amp;url=${encodeURIComponent(first.url ?? "")}`);
    expect(html).toContain("mastodon-embed");
    expect(html.indexOf("Bob answers the first")).toBeGreaterThan(0);
    expect(html.indexOf("Bob answers again")).toBeGreaterThan(html.indexOf("Bob answers the first"));
    expect(html).not.toContain('<dialog id="history"');
    const [earlier, later] = replies;
    const laterPage = await (await call(`/@m1b_dana/${first.id}?min_id=${earlier}`)).text();
    expect(laterPage).toContain("Bob answers again");
    expect(laterPage).not.toContain("Bob answers the first");
    expect(laterPage).toContain(`href="/@m1b_dana/${first.id}?max_id=${later}"`);
    const earlierPage = await (await call(`/@m1b_dana/${first.id}?max_id=${later}`)).text();
    expect(earlierPage).toContain("Bob answers the first");
    expect(earlierPage).not.toContain("Bob answers again");

    const threaded = await (await call(`/@m1b_dana/${reply.id}`)).text();
    expect(threaded).toContain("Bob asks Dana");
    expect(threaded).toContain("No replies yet.");

    const history = await (await call(`/@m1b_dana/${edited.id}`)).text();
    expect(history).toContain('<dialog id="history"');
    expect(history).toContain("Before the edit");
    expect(history).toContain("After the edit");

    expect((await call(`/@m1b_dana/${hidden.id}`, { jar: dana.jar })).status).toBe(404);
    expect((await call(`/@m1b_bob/${first.id}`)).status).toBe(404);
    expect((await call(`/@M1B_DANA/${first.id}`)).status).toBe(200);
  });

  it("serves the embed page and oEmbed for a public status only", async () => {
    const embed = await call(`/@m1b_dana/${first.id}/embed`);
    expect(embed.status).toBe(200);
    const policy = embed.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("script-src https://kopje.test/assets/embed-status.js");
    expect(policy).not.toContain("frame-ancestors");
    expect(embed.headers.get("x-frame-options")).toBeNull();
    const html = await embed.text();
    expect(robotsOf(html)).toBe("noindex");
    expect(html).toContain("First post by Dana");
    expect((await call(`/@m1b_dana/${hidden.id}/embed`)).status).toBe(404);

    const oembed = (url: string, more = "") => call(`/api/oembed?url=${encodeURIComponent(url)}${more}`);
    const found = await oembed(first.url ?? "", "&format=json&maxwidth=320");
    expect(found.status).toBe(200);
    const body = await found.json<{ html: string }>();
    expect(body).toMatchObject({
      type: "rich",
      version: "1.0",
      title: "New status by m1b_dana",
      author_name: "m1b_dana",
      author_url: `${ORIGIN}/@m1b_dana`,
      provider_name: "kopje.test",
      provider_url: `${ORIGIN}/`,
      cache_age: 86400,
      width: 320,
      height: null,
    });
    expect(body.html).toContain(`data-embed-url="${ORIGIN}/@m1b_dana/${first.id}/embed"`);
    expect(await (await oembed(first.url ?? "")).json()).toMatchObject({ width: 400 });
    for (const url of [
      hidden.url ?? "",
      `${ORIGIN}/@m1b_bob/${first.id}`,
      `https://remote.example/@m1b_dana/${first.id}`,
      `${ORIGIN}/@m1b_dana`,
      "not a url",
    ]) {
      const refused = await oembed(url);
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual({ error: "Record not found" });
    }
    expect((await oembed(first.url ?? "", "&format=xml")).status).toBe(404);
    expect((await call("/api/oembed")).status).toBe(404);
  });

  it("lists a hashtag's public posts, newest first", async () => {
    const page = await call("/tags/M1bWalks", { jar: dana.jar });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src");
    const html = await page.text();
    expect(html).toContain("<h1>#m1bwalks</h1>");
    expect(html).toContain("First post by Dana");
    expect(html).not.toContain("Unlisted post");
    expect(html).not.toContain("private words");
    expect(await (await call("/tags/m1bunused")).text()).toContain("No posts yet.");
  });

  it("hands an interaction off to a public server only, without echoing a refused one", async () => {
    for (const path of ["/@m1b_dana/interact", `/@m1b_dana/${first.id}/interact`]) {
      const form = await call(path);
      expect(form.status).toBe(200);
      expect(form.headers.get("cache-control")).toBe("private, no-cache");
      expect(form.headers.get("content-security-policy")).not.toContain("script-src");
      const html = await form.text();
      expect(robotsOf(html)).toBe("noindex");
      expect(html).toContain('name="server"');
    }
    const account = await (await call("/@m1b_dana/interact?server=Mastodon.Example")).text();
    expect(account).toContain(
      `href="https://mastodon.example/authorize_interaction?uri=${encodeURIComponent(`${ORIGIN}/ap/users/m1b_dana`)}"`,
    );
    const status = await (await call(`/@m1b_dana/${first.id}/interact?server=mastodon.example`)).text();
    expect(status).toContain(`authorize_interaction?uri=${encodeURIComponent(first.uri)}`);
    expect(status).toContain("First post by Dana");

    for (const server of ["127.0.0.1", "localhost", "user:secret@evil.example", "evil.example/path", "evil example"]) {
      const refused = await call(`/@m1b_dana/interact?server=${encodeURIComponent(server)}`);
      expect(refused.status).toBe(422);
      const html = await refused.text();
      expect(html).not.toContain("evil");
      expect(html).not.toContain("127.0.0.1");
      expect(html).toContain('name="server"');
    }
    expect((await call(`/@m1b_dana/${hidden.id}/interact`)).status).toBe(404);
    expect((await call("/@m1b_nobody/interact")).status).toBe(404);
  });
});

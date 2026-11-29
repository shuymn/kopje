import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { webFollow } from "../src/domain/interaction";
import { INTERACTION_TARGET_BYTES, interactionTarget, SESSION_LIFETIME_MS } from "../src/domain/web-session";
import type { StoreStub } from "../src/platform/store-client";
import { sha256Hex } from "../src/security/tokens";
import { csrfToken } from "../src/web/session";
import { STRINGS } from "../src/web/strings";
import { apiHarness, seedAccount, sql } from "./api-helpers";
import { countingStore, NOW, seedInstanceKey } from "./app-helpers";
import { collection, item } from "./featured-collection-helpers";
import { fixtureKeyGen, LEGACY_EMPTY_KEK } from "./federation-helpers";
import { BUILD } from "./helpers";
import { MASTODON, mastodonActor, RemoteWeb } from "./inbox-helpers";
import { AS, mastodonNote } from "./inbox-status-helpers";
import { DEST, withoutCollections } from "./move-helpers";
import { quoting } from "./quote-helpers";
import { plannedRun } from "./read-helpers";
import { seedStatus } from "./status-helpers";
import { attr, parseHtml, query, text } from "./web-dom";
import {
  type Browser,
  callback,
  cookieHeader,
  csrfOf,
  LOGIN,
  ORIGIN,
  postForm,
  SESSION,
  setCookies,
  signIn,
  startSignInAt,
} from "./web-helpers";

// /authorize_interaction (WEB-1, WEB-2, WEB-4, VIS-4, AUTH-8): the look-up form, the sign-in round trip that keeps
// its target, the look-up that fetches and stores what it finds and shows only what an anonymous viewer may see, the
// follow and its outcomes, and the wakeups after each.

const PRIVATE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; img-src 'self' https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

async function world(options: { wrapStore?: (store: StoreStub) => StoreStub } = {}) {
  const web = new RemoteWeb();
  const h = await apiHarness({}, { federation: { keygen: fixtureKeyGen, loader: web.loader }, ...options });
  const aliceId = await seedAccount(h.store, { username: "alice", email: "alice@example.com", displayName: "Alice" });
  const bob = await mastodonActor(web, "bob");
  return { ...h, web, aliceId, bob };
}

type World = Awaited<ReturnType<typeof world>>;

// bob's public Note, served at `id` (a path with an encoded slash, by default).
function servedNote(t: World, extra: Record<string, unknown> = {}) {
  const note = mastodonNote(t.bob, { id: `${t.bob.uri}/statuses/a%2Fb`, content: "<p>the note</p>", ...extra });
  t.web.serve(note.id, { "@context": AS, ...note });
  return note;
}

// Every row of every table, to show that a request wrote nothing.
function everyRow(store: StoreStub): Promise<string> {
  return runInDurableObject(store, (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map(({ name }) => `${name}: ${JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())}`)
      .join("\n"),
  );
}

// The fields of the page's form posting to `action`, as a browser submits them.
function formOf(html: string, action: string): URLSearchParams {
  const form = query(parseHtml(html), "form").find((f) => attr(f, "action") === action);
  if (form === undefined) {
    throw new Error(`no form posting to ${action}`);
  }
  const fields = new URLSearchParams();
  for (const input of query(form, "input")) {
    fields.append(attr(input, "name") ?? "", attr(input, "value") ?? "");
  }
  return fields;
}

function headersOf(response: Response) {
  return Object.fromEntries(Object.keys(PRIVATE_HEADERS).map((name) => [name, response.headers.get(name)]));
}

async function lookUpForm(t: World, browser: Browser | null, uri: string) {
  const page = await t.request(`/authorize_interaction?uri=${encodeURIComponent(uri)}`, {
    headers: browser === null ? {} : { cookie: browser.cookie },
  });
  expect(page.status).toBe(200);
  return formOf(await page.text(), "/authorize_interaction");
}

// A look-up posted from the form the page emits, and the follow form of what it found.
async function lookUp(t: World, browser: Browser, uri: string) {
  const response = await postForm(t, browser, "/authorize_interaction", await lookUpForm(t, browser, uri));
  const html = await response.text();
  return { response, html };
}

describe("GET /authorize_interaction (WEB-4)", () => {
  it("renders the look-up form, prefilled and with the session’s token, and fetches, stores and follows nothing", async () => {
    const t = await world();
    const note = servedNote(t);
    const browser = await signIn(t);
    const before = await everyRow(t.store);
    const signedOut = await t.request(`/authorize_interaction?uri=${encodeURIComponent(note.id)}`);
    const signedIn = await t.request(`/authorize_interaction?uri=${encodeURIComponent(note.id)}`, {
      headers: { cookie: browser.cookie },
    });
    for (const response of [signedOut, signedIn]) {
      expect(response.status).toBe(200);
      expect(headersOf(response)).toEqual(PRIVATE_HEADERS);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    const outForm = formOf(await signedOut.text(), "/authorize_interaction");
    expect([...outForm]).toEqual([["uri", note.id]]);
    const html = await signedIn.text();
    const inForm = formOf(html, "/authorize_interaction");
    expect(inForm.get("uri")).toBe(note.id);
    expect(inForm.get("csrf")).toMatch(/^[\w-]{43}$/);
    // The field: a URL keyboard, no spellcheck, no autocomplete="off".
    const field = query(parseHtml(html), "input").find((input) => attr(input, "name") === "uri")!;
    expect([attr(field, "inputmode"), attr(field, "spellcheck"), attr(field, "autocomplete")]).toEqual([
      "url",
      "false",
      null,
    ]);
    // Mastodon's acct parameter prefills the same field.
    expect(
      formOf(
        await (await t.request("/authorize_interaction?acct=acct:bob@mastodon.example")).text(),
        "/authorize_interaction",
      ).get("uri"),
    ).toBe("bob@mastodon.example");
    expect(t.web.fetched).toEqual([]);
    expect(await everyRow(t.store)).toBe(before);
    expect(t.doorbell).not.toHaveBeenCalled();
    expect(t.jobs).not.toHaveBeenCalled();
  });

  // Its query is read as Rack and Rails read it (readQuery): the last of a repeated name, and a name nested as two
  // kinds is 400.
  it("reads the last of a repeated uri, and refuses one nested as two kinds", async () => {
    const t = await world();
    const last = await t.request("/authorize_interaction?uri=x&uri=%40bob%40mastodon.example");
    const refused = await t.request("/authorize_interaction?uri=%40bob%40mastodon.example&uri[]=x");
    expect([formOf(await last.text(), "/authorize_interaction").get("uri"), refused.status]).toEqual([
      "@bob@mastodon.example",
      400,
    ]);
  });

  it("prefills only a bounded http(s) URL or address", async () => {
    const t = await world();
    const prefill = async (uri: string) =>
      formOf(
        await (await t.request(`/authorize_interaction?uri=${encodeURIComponent(uri)}`)).text(),
        "/authorize_interaction",
      ).get("uri");
    expect(await prefill("@bob@mastodon.example")).toBe("@bob@mastodon.example");
    for (const refused of ["javascript:alert(1)", "https://a.example/ b", "https://a.example/\u0000", "bob", "x@y@z"]) {
      expect(await prefill(refused), refused).toBe("");
    }
  });

  // The username pattern is linear (platform/domain-name.ts USERNAME): an address at INTERACTION_TARGET_BYTES whose
  // username is a run of underscores ending in a character a username cannot hold is read within a generous time by
  // the page (uri and acct) and the form, without a session. The same run ending in a letter is kept by each, so each
  // read the address.
  it("reads an address at INTERACTION_TARGET_BYTES within a generous time, without a session", async () => {
    const t = await world();
    const address = (last: string) =>
      `x${"_".repeat(INTERACTION_TARGET_BYTES - "x@a.example".length - 1)}${last}@a.example`;
    expect(new TextEncoder().encode(address("!")).length).toBe(INTERACTION_TARGET_BYTES);
    const reads = async (target: string) => {
      const page = (query: string) => t.request(`/authorize_interaction?${query}=${encodeURIComponent(target)}`);
      const uri = formOf(await (await page("uri")).text(), "/authorize_interaction").get("uri");
      const acct = formOf(await (await page("acct")).text(), "/authorize_interaction").get("uri");
      const posted = await t.request("/authorize_interaction", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ uri: target }).toString(),
      });
      return [uri, acct, posted.status, posted.headers.get("location")];
    };
    const started = performance.now();
    const refused = await reads(address("!"));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(refused).toEqual([
      "",
      "",
      303,
      `/login?${new URLSearchParams({ return: "/authorize_interaction" }).toString()}`,
    ]);
    const kept = address("x");
    expect(await reads(kept)).toEqual([
      kept,
      kept,
      303,
      `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: kept }).toString()}`,
    ]);
    expect(t.web.fetched).toEqual([]);
  });
});

// Mastodon 4.7.5's remote interaction helper, which reads another server's WebFinger answer from the browser, ported
// literally (app/javascript/entrypoints/remote_interaction_helper.ts:13-88 at v4.7.5, with Array.isArray for its
// `instanceof Array`, the same within one realm): the template of the action's FEP-3b86 intent, else the Object
// intent's, else the subscribe template.
interface JRDLink {
  rel: string;
  template?: string;
  href?: string;
}

const isJRDLink = (link: unknown): link is JRDLink =>
  typeof link === "object" &&
  link !== null &&
  "rel" in link &&
  typeof link.rel === "string" &&
  (!("template" in link) || typeof link.template === "string") &&
  (!("href" in link) || typeof link.href === "string");

const findLink = (rel: string, data: unknown): JRDLink | undefined => {
  if (typeof data === "object" && data !== null && "links" in data && Array.isArray(data.links)) {
    return data.links.find((link): link is JRDLink => isJRDLink(link) && link.rel === rel);
  } else {
    return undefined;
  }
};

const intentParams = (intent: string): [string, string] | null => {
  switch (intent) {
    case "follow":
      return ["https://w3id.org/fep/3b86/Follow", "object"];
    case "reblog":
      return ["https://w3id.org/fep/3b86/Announce", "object"];
    case "favourite":
      return ["https://w3id.org/fep/3b86/Like", "object"];
    case "vote":
    case "reply":
      return ["https://w3id.org/fep/3b86/Object", "object"];
    default:
      return null;
  }
};

const findTemplateLink = (data: unknown, intent: string): [string, string] | [null, null] => {
  const [needle, param] = intentParams(intent) ?? ["http://ostatus.org/schema/1.0/subscribe", "uri"];
  const match = findLink(needle, data);
  if (match?.template) {
    return [match.template, param];
  }
  let fallback = findLink("https://w3id.org/fep/3b86/Object", data);
  if (fallback?.template) {
    return [fallback.template, "object"];
  }
  fallback = findLink("http://ostatus.org/schema/1.0/subscribe", data);
  if (fallback?.template) {
    return [fallback.template, "uri"];
  }
  return [null, null];
};

// The interaction modal's fill of the chosen template, where it then sends the browser
// (app/javascript/mastodon/features/interaction_modal/index.tsx:169-176 at v4.7.5).
const filledTemplate = (template: string, param: string, resourceUrl: string) =>
  new URL(template.replace(`{${param}}`, encodeURIComponent(resourceUrl))).toString();

// FEP-3b86's Object intent, which every WebFinger answer carries (federation/federation.ts), opens the look-up form at
// the GET above, which fetches, stores and follows nothing (WEB-4, FEP-3b86 §6.1).
describe("the FEP-3b86 Object intent (WEB-4)", () => {
  const OBJECT_TEMPLATE = `${ORIGIN}/authorize_interaction?uri={object}`;

  // alice with a key her actor document can publish (seedAccount stores none that parses), so WebFinger answers her.
  async function withKey(t: World) {
    const { privkey, salt, pubkey } = LEGACY_EMPTY_KEK;
    await sql(
      t.store,
      "UPDATE local_accounts SET privkey = ?, privkey_salt = ?, pubkey = ? WHERE account_id = ?",
      privkey.slice().buffer,
      salt.slice().buffer,
      pubkey,
      t.aliceId,
    );
  }

  // A WebFinger answer of this instance, as another server's browser reads it.
  async function webFinger(t: World, resource: string): Promise<unknown> {
    const response = await t.request(`/.well-known/webfinger?resource=${encodeURIComponent(resource)}`);
    expect(response.status).toBe(200);
    return response.json();
  }

  // The `uri` field of the look-up form at an absolute URL of this instance.
  async function prefilled(t: World, url: string, cookie: string | null) {
    const { origin, pathname, search } = new URL(url);
    expect(origin).toBe(ORIGIN);
    const page = await t.request(`${pathname}${search}`, cookie === null ? {} : { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(headersOf(page)).toEqual(PRIVATE_HEADERS);
    return formOf(await page.text(), "/authorize_interaction").get("uri");
  }

  it("opens the look-up form from the Object template, prefilled with the object's id exactly, fetching, storing and following nothing", async () => {
    const t = await world();
    const local = `${ORIGIN}/ap/o/0f8fad5b-d9cb-469f-a165-70867728950e`;
    await seedStatus(t.store, { accountId: t.aliceId, visibility: "public", uri: local });
    await withKey(t);
    const answer = await webFinger(t, "acct:alice@kopje.test");
    const template = findLink("https://w3id.org/fep/3b86/Object", answer)?.template;
    expect(template).toBe(OBJECT_TEMPLATE);
    const browser = await signIn(t);
    const before = await everyRow(t.store);
    for (const id of [
      "https://mastodon.example/users/bob/statuses/115123456789012345",
      "https://mastodon.example/@bob",
      "https://mastodon.example/objects/a%2Fb?x=1&y=a+b=c#part",
      "https://mastodon.example/@bob/ノート",
      local,
    ]) {
      // FEP-3b86 §3.3: the value is percent-encoded.
      const url = template!.replace("{object}", encodeURIComponent(id));
      for (const cookie of [null, browser.cookie]) {
        expect([id, cookie !== null, await prefilled(t, url, cookie)]).toEqual([id, cookie !== null, id]);
      }
    }
    expect(t.web.fetched).toEqual([]);
    expect(await everyRow(t.store)).toBe(before);
    expect(t.doorbell).not.toHaveBeenCalled();
    expect(t.jobs).not.toHaveBeenCalled();
  });

  it("leads Mastodon 4.7.5's remote interaction helper to the Object intent for every action", async () => {
    const t = await world();
    await withKey(t);
    const status = "https://mastodon.example/users/bob/statuses/115123456789012345";
    // What the modal names (resourceUrl): a status's uri, and the account's url for a follow.
    const actions = [
      ["follow", "https://mastodon.example/@bob"],
      ["reblog", status],
      ["favourite", status],
      ["vote", status],
      ["reply", status],
    ];
    // The helper asks by the address a person types (fromAcct) or by the URL they paste (fromURL).
    for (const resource of ["acct:alice@kopje.test", `${ORIGIN}/ap/users/alice`]) {
      const answer = await webFinger(t, resource);
      for (const [intent, resourceUrl] of actions) {
        const [template, param] = findTemplateLink(answer, intent!);
        expect([resource, intent, template, param]).toEqual([resource, intent, OBJECT_TEMPLATE, "object"]);
        const url = filledTemplate(template!, param!, resourceUrl!);
        expect(url).toBe(`${ORIGIN}/authorize_interaction?uri=${encodeURIComponent(resourceUrl!)}`);
        expect(await prefilled(t, url, null)).toBe(resourceUrl);
      }
    }
    expect(t.web.fetched).toEqual([]);
  });
});

describe("the interaction target (UTF-8 bytes)", () => {
  it("accepts INTERACTION_TARGET_BYTES and refuses one byte more, NUL and astral characters counted in bytes", () => {
    const base = "https://a.example/";
    // Four bytes each: 2,048 bytes is the base and 507 astral characters and two ASCII ones.
    const astral = "\u{1F600}".repeat(Math.floor((INTERACTION_TARGET_BYTES - base.length) / 4));
    const fill = "x".repeat(INTERACTION_TARGET_BYTES - base.length - astral.length * 2);
    const atBound = `${base}${astral}${fill}`;
    expect(new TextEncoder().encode(atBound).length).toBe(INTERACTION_TARGET_BYTES);
    expect(interactionTarget(atBound)).toBe(atBound);
    expect(interactionTarget(`${atBound}x`)).toBeNull();
    expect(interactionTarget(`${base}\u0000`)).toBeNull();
    expect(interactionTarget("acct:bob@mastodon.example")).toBe("acct:bob@mastodon.example");
    expect(interactionTarget("ftp://a.example/")).toBeNull();
  });
});

describe("the sign-in round trip (WEB-4)", () => {
  it("keeps a URL target with an encoded slash through sign-in, and looks it up from the form it returns to", async () => {
    const t = await world();
    const note = servedNote(t);
    expect(note.id).toContain("%2F");
    // The form a signed-out browser gets, posted from this origin: to sign in, with the target.
    const form = await lookUpForm(t, null, note.id);
    const posted = await t.request("/authorize_interaction", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(posted.status).toBe(303);
    const login = posted.headers.get("location")!;
    expect(login).toBe(
      `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: note.id }).toString()}`,
    );
    expect(t.web.fetched).toEqual([]);
    // The attempt keeps the target; the return path stays the fixed path.
    const started = await startSignInAt(t, login);
    const attempts = await sql<{ value: string }>(
      t.store,
      "SELECT value FROM kopje_state WHERE name LIKE 'web_login:%'",
    );
    expect(attempts.map((row) => JSON.parse(row.value) as unknown)).toMatchObject([
      { returnTo: "/authorize_interaction", interaction: note.id },
    ]);
    const back = await callback(t, started.callback, { [LOGIN]: started.loginCookie });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(`/authorize_interaction?uri=${encodeURIComponent(note.id)}`);
    const sessionCookie = setCookies(back).values.get(SESSION)!;
    const browser = { session: sessionCookie, cookie: cookieHeader({ [SESSION]: sessionCookie }) };

    // The page it returns to, prefilled with a fresh token; the look-up posted from it finds the note.
    const page = await t.request(back.headers.get("location")!, { headers: { cookie: browser.cookie } });
    const fields = formOf(await page.text(), "/authorize_interaction");
    expect(fields.get("uri")).toBe(note.id);
    const found = await postForm(t, browser, "/authorize_interaction", fields);
    expect(found.status).toBe(200);
    expect(headersOf(found)).toEqual(PRIVATE_HEADERS);
    const html = await found.text();
    expect(html).toContain("the note");
    expect(t.web.fetched).toContain(note.id);
    expect(await sql(t.store, "SELECT visibility FROM statuses WHERE uri = ?", note.id)).toEqual([
      { visibility: "public" },
    ]);
    // The follow form names the author and returns to the same target.
    const follow = formOf(html, "/authorize_interaction/follow");
    expect(follow.get("uri")).toBe(note.id);
    const bobId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", t.bob.uri))[0]?.id;
    expect(follow.get("account_id")).toBe(bobId);
  });

  it("stores no target that is not a bounded URL or address, nor one for another return path", async () => {
    const t = await world();
    // Where the callback goes, and the target the attempt kept until then.
    const attempt = async (path: string) => {
      const started = await startSignInAt(t, path);
      const kept = await sql<{ value: string }>(t.store, "SELECT value FROM kopje_state WHERE name LIKE 'web_login:%'");
      const back = await callback(t, started.callback, { [LOGIN]: started.loginCookie });
      const { interaction } = JSON.parse(kept[0]?.value ?? "{}") as { interaction?: string | null };
      return [back.headers.get("location"), interaction];
    };
    const base = "https://a.example/";
    const long = `${base}${"x".repeat(INTERACTION_TARGET_BYTES - base.length + 1)}`;
    for (const interaction of ["javascript:alert(1)", long, `${base}\u0000`, `${base} x`]) {
      const path = `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction }).toString()}`;
      expect(await attempt(path), interaction).toEqual(["/authorize_interaction", null]);
    }
    const elsewhere = `/login?${new URLSearchParams({ return: "/settings", interaction: `${base}x` }).toString()}`;
    expect(await attempt(elsewhere)).toEqual(["/settings", null]);
    // The guard ran: the same attempt with a bounded target comes back to it.
    const kept = `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: `${base}x` }).toString()}`;
    expect(await attempt(kept)).toEqual([`/authorize_interaction?uri=${encodeURIComponent(`${base}x`)}`, `${base}x`]);
  });

  it("keeps an encoded-slash target through a cancelled sign-in and the retry it links", async () => {
    const t = await world();
    const note = servedNote(t);
    const login = `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: note.id }).toString()}`;
    const started = await startSignInAt(t, login);
    const cancelled = new URL(started.callback);
    cancelled.searchParams.delete("code");
    cancelled.searchParams.set("error", "access_denied");
    const page = await callback(t, cancelled, { [LOGIN]: started.loginCookie });
    expect(page.status).toBe(403);
    const retry = query(parseHtml(await page.text()), "a")
      .map((a) => attr(a, "href"))
      .find((href) => href?.startsWith("/login") === true);
    expect(retry).toBe(login);
    const again = await startSignInAt(t, retry!);
    const back = await callback(t, again.callback, { [LOGIN]: again.loginCookie });
    expect(back.headers.get("location")).toBe(`/authorize_interaction?uri=${encodeURIComponent(note.id)}`);
  });

  it("keeps a target in the Store only with the interaction return path, whatever the Worker sends", async () => {
    const t = await world();
    const begin = (returnTo: string, name: string) =>
      t.store.beginWebLogin(BUILD, {
        clientId: "web",
        secret: "secret",
        redirectUri: `${ORIGIN}/auth/callback`,
        attemptHash: name,
        state: "state",
        challenge: "challenge",
        returnTo,
        interaction: "https://a.example/x",
        startedWith: null,
        now: NOW,
      });
    await begin("/settings", "settings");
    await begin("/authorize_interaction", "interaction");
    const kept = await sql<{ name: string; value: string }>(
      t.store,
      "SELECT name, value FROM kopje_state WHERE name LIKE 'web_login:%' ORDER BY name",
    );
    expect(kept.map((row) => [row.name, (JSON.parse(row.value) as { interaction: unknown }).interaction])).toEqual([
      ["web_login:interaction", "https://a.example/x"],
      ["web_login:settings", null],
    ]);
  });

  // R21: the follow service refuses a moved account (followAccount's forbidden), which the page shows as refused.
  it("refuses an account that has moved, and requests it once its move is cleared", async () => {
    const t = await world();
    const browser = await signIn(t);
    const credential = { tokenHash: await sha256Hex(browser.session), scope: "write:follows" as const, now: NOW };
    const moved = await seedAccount(t.store, { username: "moved", domain: "remote.example" });
    const target = await seedAccount(t.store, { username: "target", domain: "remote.example" });
    await sql(t.store, "UPDATE accounts SET moved_to_account_id = ? WHERE id = ?", target, moved);
    const input = { credential, target: moved, now: NOW, present: { origin: ORIGIN } };
    const run = async () => (await plannedRun(t, /^$/, webFollow, input, true)).result;
    expect(await run()).toMatchObject({ status: "ok", value: { outcome: "refused", account: { id: moved } } });
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE target_account_id = ?", moved)).toEqual([]);
    await sql(t.store, "UPDATE accounts SET moved_to_account_id = NULL WHERE id = ?", moved);
    expect(await run()).toMatchObject({ status: "ok", value: { outcome: "requested", account: { id: moved } } });
  });

  it("reads the follow state by its key (follows_pair), with statistics older than the follows", async () => {
    const t = await world();
    const browser = await signIn(t);
    const credential = { tokenHash: await sha256Hex(browser.session), scope: "write:follows" as const, now: NOW };
    const carol = await seedAccount(t.store, { username: "carol", email: "carol@example.com" });
    await sql(t.store, "ANALYZE");
    // Grown past the statistics: alice follows 500 more accounts.
    for (let i = 0; i < 500; i++) {
      await seedAccount(t.store, { username: `f${i}` }).then((id) =>
        sql(
          t.store,
          "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
          t.aliceId,
          id,
        ),
      );
    }
    const { result, plans } = await plannedRun(t, /^SELECT state FROM follows/, webFollow, {
      credential,
      target: carol,
      now: NOW,
      present: { origin: ORIGIN },
    });
    expect(result).toMatchObject({ status: "ok", value: { outcome: "followed", account: { id: carol } } });
    expect(plans.map((p) => [p.plan, p.rows])).toEqual([
      [["SEARCH follows USING INDEX follows_pair (account_id=? AND target_account_id=?)"], 0],
    ]);
  });
});

describe("POST /authorize_interaction (look-up)", () => {
  it("refuses a missing, null or foreign Origin and a missing or wrong token, writing and fetching nothing", async () => {
    const t = await world();
    const note = servedNote(t);
    const browser = await signIn(t);
    const other = await signIn(t);
    const form = await lookUpForm(t, browser, note.id);
    const before = await everyRow(t.store);
    const refusals: [string, URLSearchParams, string | null][] = [
      ["no origin", form, null],
      ["null origin", form, "null"],
      ["foreign origin", form, "https://evil.example"],
      ["no token", new URLSearchParams({ uri: note.id }), ORIGIN],
      ["wrong token", new URLSearchParams({ uri: note.id, csrf: "x".repeat(43) }), ORIGIN],
      ["another session’s token", await lookUpForm(t, other, note.id), ORIGIN],
    ];
    for (const [name, fields, origin] of refusals) {
      const response = await postForm(t, browser, "/authorize_interaction", fields, origin);
      expect(response.status, name).toBe(403);
      expect(headersOf(response), name).toEqual(PRIVATE_HEADERS);
    }
    expect(t.web.fetched).toEqual([]);
    expect(await everyRow(t.store)).toBe(before);
    expect(t.jobs).not.toHaveBeenCalled();
    // The guard ran: the form as emitted, from this origin, looks the note up.
    const accepted = await postForm(t, browser, "/authorize_interaction", form);
    expect(accepted.status).toBe(200);
    expect(t.web.fetched).toContain(note.id);
  });

  it("sends a session without write:follows to sign in again before fetching anything, and retires it (AUTH-8)", async () => {
    const t = await world();
    const note = servedNote(t);
    const old = await signIn(t);
    const form = await lookUpForm(t, old, note.id);
    // A session issued before the web client had write:follows.
    await sql(
      t.store,
      "UPDATE oauth_tokens SET scopes = 'read:accounts write:accounts write:media' WHERE token_hash = ?",
      await sha256Hex(old.session),
    );
    const before = await everyRow(t.store);
    const response = await postForm(t, old, "/authorize_interaction", form);
    expect(response.status).toBe(303);
    const login = response.headers.get("location")!;
    expect(login).toBe(
      `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: note.id }).toString()}`,
    );
    // The live session is kept for the sign-in, which replaces it.
    expect(setCookies(response).lines).toEqual([]);
    expect(t.web.fetched).toEqual([]);
    expect(await everyRow(t.store)).toBe(before);

    const started = await startSignInAt(t, login, "alice@example.com", old);
    const back = await callback(t, started.callback, { [LOGIN]: started.loginCookie, [SESSION]: old.session });
    expect(back.headers.get("location")).toBe(`/authorize_interaction?uri=${encodeURIComponent(note.id)}`);
    const fresh = setCookies(back).values.get(SESSION)!;
    const renewed = { session: fresh, cookie: cookieHeader({ [SESSION]: fresh }) };
    // The old session is retired, as a cookie and as a bearer token; the new one has the scope and looks up.
    expect((await t.request("/settings", { headers: { cookie: old.cookie } })).status).toBe(302);
    expect(
      (await t.request("/api/v1/accounts/verify_credentials", { headers: { authorization: `Bearer ${old.session}` } }))
        .status,
    ).toBe(401);
    expect((await t.request("/settings", { headers: { cookie: renewed.cookie } })).status).toBe(200);
    const found = await lookUp(t, renewed, note.id);
    expect(found.response.status).toBe(200);
    expect(found.html).toContain("the note");
  });

  it("starts a family of its own when the upgrade signs in another account, so the retired cookie cannot sign it out", async () => {
    const t = await world();
    await seedAccount(t.store, { username: "bob", email: "bob@example.com", displayName: "Bob" });
    const note = servedNote(t);
    const alice = await signIn(t);
    const form = await lookUpForm(t, alice, note.id);
    await sql(
      t.store,
      "UPDATE oauth_tokens SET scopes = 'read:accounts write:accounts write:media' WHERE token_hash = ?",
      await sha256Hex(alice.session),
    );
    const login = (await postForm(t, alice, "/authorize_interaction", form)).headers.get("location")!;
    // Alice's browser signs in again, and Access authenticates Bob.
    const started = await startSignInAt(t, login, "bob@example.com", alice);
    const back = await callback(t, started.callback, { [LOGIN]: started.loginCookie, [SESSION]: alice.session });
    expect(back.status).toBe(303);
    const fresh = setCookies(back).values.get(SESSION)!;
    const bob = { session: fresh, cookie: cookieHeader({ [SESSION]: fresh }) };
    const whoami = (token: string) =>
      t.request("/api/v1/accounts/verify_credentials", { headers: { authorization: `Bearer ${token}` } });
    const me = await whoami(bob.session);
    expect(me.status).toBe(200);
    expect((await me.json<{ username: string }>()).username).toBe("bob");
    // Alice's session is retired, as a cookie and as a bearer token.
    expect((await t.request("/settings", { headers: { cookie: alice.cookie } })).status).toBe(302);
    expect((await whoami(alice.session)).status).toBe(401);
    // Her retired cookie and its form token, replayed to sign-out, end nothing of Bob's.
    const replay = await postForm(t, alice, "/logout", { csrf: await csrfToken(alice.session) });
    expect(replay.status).toBe(200);
    expect((await t.request("/settings", { headers: { cookie: bob.cookie } })).status).toBe(200);
    expect((await whoami(bob.session)).status).toBe(200);
    // The guard ran: Bob's own sign-out ends his session.
    await postForm(t, bob, "/logout", { csrf: await csrfOf(t, bob) });
    expect((await whoami(bob.session)).status).toBe(401);
  });

  it("never reuses a family recorded without its account, such as an older one two accounts shared", async () => {
    const t = await world();
    await seedAccount(t.store, { username: "bob", email: "bob@example.com", displayName: "Bob" });
    const alice = await signIn(t);
    const bob = await signIn(t, "bob@example.com");
    const [aliceHash, bobHash] = [await sha256Hex(alice.session), await sha256Hex(bob.session)];
    const state = async (name: string) =>
      JSON.parse(
        (await sql<{ value: string }>(t.store, "SELECT value FROM kopje_state WHERE name = ?", name))[0]?.value ??
          "null",
      ) as { family: string; expiresAt: number } | null;
    // An older record: one family, written before owners were recorded, holding Alice's retired session and Bob's
    // live one (what a browser that signed in as Alice, then as Bob, was left with).
    const shared = (await state(`web_session:${aliceHash}`))!;
    await sql(
      t.store,
      "UPDATE kopje_state SET value = ? WHERE name = ?",
      JSON.stringify({ ...(await state(`web_session:${bobHash}`))!, family: shared.family }),
      `web_session:${bobHash}`,
    );
    await sql(
      t.store,
      "UPDATE kopje_state SET value = ? WHERE name = ?",
      JSON.stringify({ current: bobHash, ended: false, expiresAt: shared.expiresAt }),
      `web_family:${shared.family}`,
    );
    await sql(t.store, "DELETE FROM oauth_tokens WHERE token_hash = ?", aliceHash);

    // Bob's browser signs in again: the new session starts a family of its own.
    const started = await startSignInAt(t, "/login", "bob@example.com", bob);
    const back = await callback(t, started.callback, { [LOGIN]: started.loginCookie, [SESSION]: bob.session });
    const fresh = setCookies(back).values.get(SESSION)!;
    const renewed = { session: fresh, cookie: cookieHeader({ [SESSION]: fresh }) };
    const family = (await state(`web_session:${await sha256Hex(renewed.session)}`))!.family;
    expect(family).not.toBe(shared.family);
    const whoami = (token: string) =>
      t.request("/api/v1/accounts/verify_credentials", { headers: { authorization: `Bearer ${token}` } });
    expect((await whoami(bob.session)).status).toBe(401);
    // Alice's retired cookie and its form token, replayed to sign-out, end nothing of Bob's.
    expect((await postForm(t, alice, "/logout", { csrf: await csrfToken(alice.session) })).status).toBe(200);
    expect((await t.request("/settings", { headers: { cookie: renewed.cookie } })).status).toBe(200);
    expect((await whoami(renewed.session)).status).toBe(200);
    // The guard ran: Bob's own sign-out ends it.
    await postForm(t, renewed, "/logout", { csrf: await csrfOf(t, renewed) });
    expect((await whoami(renewed.session)).status).toBe(401);
  });

  it("drops a revoked, expired or suspended session and fetches, stores and wakes nothing", async () => {
    for (const ending of ["revoked", "expired", "suspended"] as const) {
      const t = await world();
      const note = servedNote(t);
      const browser = await signIn(t);
      const lookUpFields = await lookUpForm(t, browser, note.id);
      const followFields = new URLSearchParams(lookUpFields);
      followFields.set("account_id", t.aliceId);
      if (ending === "revoked") {
        await sql(t.store, "DELETE FROM oauth_tokens WHERE token_hash = ?", await sha256Hex(browser.session));
      } else if (ending === "expired") {
        t.now.mockReturnValue(NOW + SESSION_LIFETIME_MS);
      } else {
        await sql(
          t.store,
          "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
          new Date(NOW).toISOString(),
          t.aliceId,
        );
      }
      const before = await everyRow(t.store);
      for (const path of ["/authorize_interaction", "/authorize_interaction/follow"]) {
        const response = await postForm(t, browser, path, path.endsWith("follow") ? followFields : lookUpFields);
        expect([ending, path, response.status]).toEqual([ending, path, 303]);
        expect(response.headers.get("location")).toMatch(/^\/login\?return=%2Fauthorize_interaction&interaction=/);
        expect(setCookies(response).lines.find((line) => line.startsWith(`${SESSION}=`))).toMatch(/Max-Age=0/);
      }
      expect(t.web.fetched).toEqual([]);
      expect(await everyRow(t.store)).toBe(before);
      expect([t.doorbell.mock.calls.length, t.jobs.mock.calls.length]).toEqual([0, 0]);
    }
  });

  it("refuses a session that expires while the target is fetched, judged at the time after the fetch", async () => {
    const t = await world();
    const note = servedNote(t);
    const browser = await signIn(t);
    const form = await lookUpForm(t, browser, note.id);
    const held = t.web.hold(note.id);
    const pending = postForm(t, browser, "/authorize_interaction", form);
    await held.reached;
    t.now.mockReturnValue(NOW + SESSION_LIFETIME_MS);
    held.release();
    const response = await pending;
    expect(response.status).toBe(303);
    expect(t.web.fetched).toContain(note.id);
    expect(await sql(t.store, "SELECT id FROM statuses")).toEqual([]);
  });

  it("answers 503 before any fetch while the Store refuses writes, with its signing key stored, and wakes nothing", async () => {
    const t = await world();
    const note = servedNote(t);
    const browser = await signIn(t);
    const lookUpFields = await lookUpForm(t, browser, note.id);
    const followFields = new URLSearchParams(lookUpFields);
    followFields.set("account_id", t.aliceId);
    await seedInstanceKey(t.store);
    await t.store.setMaintenance(BUILD, true);
    const before = await everyRow(t.store);
    expect((await postForm(t, browser, "/authorize_interaction", lookUpFields)).status).toBe(503);
    expect((await postForm(t, browser, "/authorize_interaction/follow", followFields)).status).toBe(503);
    expect(t.web.fetched).toEqual([]);
    expect(await everyRow(t.store)).toBe(before);
    expect([t.doorbell.mock.calls.length, t.jobs.mock.calls.length]).toEqual([0, 0]);
    // The guard ran: once writes are admitted, the same look-up fetches the note.
    await t.store.setMaintenance(BUILD, false);
    expect((await postForm(t, browser, "/authorize_interaction", lookUpFields)).status).toBe(200);
    expect(t.web.fetched).toContain(note.id);
  });

  it("answers the Origin before reading the body, oversized or malformed, on both POSTs", async () => {
    const t = await world();
    const browser = await signIn(t);
    // A body that records whether anything read it (no read ahead: high-water mark 0).
    const body = (bytes: Uint8Array) => {
      const read = { pulled: false };
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read.pulled = true;
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return { read, stream };
    };
    const oversized = new TextEncoder().encode(`uri=${"x".repeat(70 * 1024)}`);
    const malformed = new TextEncoder().encode("--x\r\nnot a part");
    for (const path of ["/authorize_interaction", "/authorize_interaction/follow"]) {
      for (const [name, bytes, type] of [
        ["oversized", oversized, "application/x-www-form-urlencoded"],
        ["malformed", malformed, "multipart/form-data; boundary=x"],
      ] as const) {
        for (const origin of [ORIGIN, "https://evil.example"]) {
          const { read, stream } = body(bytes);
          const response = await t.request(path, {
            method: "POST",
            headers: { cookie: browser.cookie, origin, "content-type": type },
            body: stream,
          });
          // A foreign Origin is refused unread; from this origin the body is read and refused (the witness).
          const expected = origin === ORIGIN ? [400, true] : [403, false];
          expect([path, name, origin, response.status, read.pulled]).toEqual([path, name, origin, ...expected]);
        }
      }
    }
  });

  it("refuses a session revoked while the target was fetched, and stores nothing of it", async () => {
    const calls: string[] = [];
    // Each Store call the requests make, by name, once it has answered.
    const t = await world({ wrapStore: (store) => countingStore(store, (name) => calls.push(name)).stub });
    const note = servedNote(t);
    const browser = await signIn(t);
    const form = await lookUpForm(t, browser, note.id);
    const held = t.web.hold(note.id);
    const pending = postForm(t, browser, "/authorize_interaction", form);
    await held.reached;
    await sql(t.store, "DELETE FROM oauth_tokens WHERE token_hash = ?", await sha256Hex(browser.session));
    calls.length = 0;
    held.release();
    const response = await pending;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toMatch(/^\/login\?return=%2Fauthorize_interaction&interaction=/);
    // The fetch completed and the Store call was made, and refused in its transaction.
    expect(calls).toContain("resolveInteraction");
    expect(await sql(t.store, "SELECT id FROM statuses")).toEqual([]);
    expect(await sql(t.store, "SELECT id FROM accounts WHERE uri = ?", t.bob.uri)).toEqual([]);
    expect(t.jobs).not.toHaveBeenCalled();
  });

  it("shows a status only when an anonymous viewer may see it, though the instance actor was answered (VIS-4)", async () => {
    const t = await world();
    const browser = await signIn(t);
    const followers = mastodonNote(t.bob, {
      to: [`${t.bob.uri}/followers`],
      cc: [],
      content: "<p>for followers only</p>",
    });
    t.web.serve(followers.id, { "@context": AS, ...followers });
    // alice follows bob: she may see it through the API, and the page still shows it to nobody.
    const { html } = await lookUp(t, browser, followers.id);
    const bobId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", t.bob.uri))[0]!.id;
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      t.aliceId,
      bobId,
    );
    const again = await lookUp(t, browser, followers.id);
    for (const page of [html, again.html]) {
      expect(page).not.toContain("for followers only");
      expect(text(parseHtml(page))).toContain("Nothing that can be followed was found at this address.");
      expect(query(parseHtml(page), "form").map((f) => attr(f, "action"))).not.toContain(
        "/authorize_interaction/follow",
      );
    }
    // Fetched and stored with its audience: the branch that judges it ran.
    expect(t.web.fetched).toContain(followers.id);
    expect(await sql(t.store, "SELECT visibility FROM statuses WHERE uri = ?", followers.id)).toEqual([
      { visibility: "private" },
    ]);
    // A public one by the same author is shown.
    const shown = await lookUp(t, browser, servedNote(t).id);
    expect(shown.html).toContain("the note");
  });

  it("shows a found post’s video and audio as links, under the private CSP, which plays no media", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t, {
      attachment: [
        { type: "Document", mediaType: "video/mp4", url: "https://remote.example/media/clip.mp4", name: "a clip" },
        { type: "Document", mediaType: "audio/mpeg", url: "https://remote.example/media/song.mp3", name: "a song" },
      ],
    });
    const { response, html } = await lookUp(t, browser, note.id);
    expect(response.status).toBe(200);
    expect(headersOf(response)).toEqual(PRIVATE_HEADERS);
    const doc = parseHtml(html);
    // Stored as video and audio: the branch that turns players into links ran.
    expect(await sql(t.store, "SELECT type FROM media_attachments ORDER BY position")).toEqual([
      { type: "video" },
      { type: "audio" },
    ]);
    expect([...query(doc, "video"), ...query(doc, "audio")]).toEqual([]);
    expect(
      query(doc, "a")
        .filter((a) => attr(a, "class") === "media-file")
        .map((a) => [attr(a, "href"), text(a)]),
    ).toEqual([
      ["https://remote.example/media/clip.mp4", "a clip Open on remote.example"],
      ["https://remote.example/media/song.mp3", "a song Open on remote.example"],
    ]);
  });

  it("finds this instance’s accounts and posts by address, profile URL and permalink, without fetching", async () => {
    const t = await world();
    const browser = await signIn(t);
    const carolId = await seedAccount(t.store, { username: "carol", email: "carol@example.com" });
    const shown = await seedStatus(t.store, {
      accountId: carolId,
      visibility: "public",
      content: "<p>carol here</p>",
      uri: `${ORIGIN}/ap/o/shown`,
    });
    const hidden = await seedStatus(t.store, {
      accountId: carolId,
      visibility: "private",
      content: "<p>carol only</p>",
      uri: `${ORIGIN}/ap/o/hidden`,
    });
    const followTarget = async (uri: string) => {
      const { response, html } = await lookUp(t, browser, uri);
      expect(response.status, uri).toBe(200);
      const form = query(parseHtml(html), "form").find((f) => attr(f, "action") === "/authorize_interaction/follow");
      return {
        html,
        account: form === undefined ? null : formOf(html, "/authorize_interaction/follow").get("account_id"),
      };
    };
    for (const uri of [
      "@carol@kopje.test",
      "carol@KOPJE.test",
      "acct:carol@kopje.test",
      `${ORIGIN}/@carol`,
      `${ORIGIN}/@Carol/`,
      `${ORIGIN}/@carol@kopje.test`,
      `${ORIGIN}/ap/users/carol`,
    ]) {
      expect((await followTarget(uri)).account, uri).toBe(carolId);
    }
    for (const uri of [`${ORIGIN}/@carol/${shown}`, `${ORIGIN}/ap/o/shown`]) {
      const found = await followTarget(uri);
      expect([uri, found.account]).toEqual([uri, carolId]);
      expect(found.html).toContain("carol here");
    }
    // Not shown: a private post, another author's path, an unknown account and a suspended one.
    const daveId = await seedAccount(t.store, { username: "dave", email: "dave@example.com" });
    await sql(
      t.store,
      "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
      new Date(NOW).toISOString(),
      daveId,
    );
    for (const uri of [
      `${ORIGIN}/@carol/${hidden}`,
      `${ORIGIN}/ap/o/hidden`,
      `${ORIGIN}/@alice/${shown}`,
      "@nobody@kopje.test",
      `${ORIGIN}/@nobody`,
      "@dave@kopje.test",
      `${ORIGIN}/@dave`,
    ]) {
      const found = await followTarget(uri);
      expect([uri, found.account]).toEqual([uri, null]);
      expect(found.html).not.toContain("carol only");
    }
    expect(t.web.fetched).toEqual([]);
  });

  // bob's document names no collection here, so the look-up of the account asks for no round (the next tests).
  it("finds an account by its address, and asks for the quote round of a stored quote at once", async () => {
    const t = await world();
    const browser = await signIn(t);
    t.web.serve(t.bob.uri, withoutCollections(t.bob.document));
    t.web.serve(
      `${MASTODON}/.well-known/webfinger?resource=${encodeURIComponent("acct:bob@mastodon.example")}`,
      {
        subject: "acct:bob@mastodon.example",
        links: [{ rel: "self", type: "application/activity+json", href: t.bob.uri }],
      },
      "application/jrd+json",
    );
    const account = await lookUp(t, browser, "@bob@mastodon.example");
    expect(account.response.status).toBe(200);
    expect(formOf(account.html, "/authorize_interaction/follow").get("uri")).toBe("@bob@mastodon.example");
    expect(t.jobs).not.toHaveBeenCalled();

    const quote = quoting(t.bob, `${MASTODON}/users/bob/statuses/quoted`, `${t.bob.uri}/quote_authorizations/1`);
    t.web.serve(quote.id, { "@context": AS, ...quote });
    const found = await lookUp(t, browser, quote.id);
    expect(found.response.status).toBe(200);
    // Asked during the request, with no cron run.
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  // An account whose document names its collections asks for their sync, and one whose document names, as its movedTo,
  // an account Kopje does not know is left with a pending move, which the account's collection sync resolves: the
  // look-up asks for that round at once. The look-up of the same account naming neither, above, asks for none.
  it("asks for a jobs round at once for an account whose collections it asks to read", async () => {
    const t = await world();
    const browser = await signIn(t);
    const account = await lookUp(t, browser, t.bob.uri);
    expect(account.response.status).toBe(200);
    expect(await sql(t.store, "SELECT 1 FROM collection_syncs")).toHaveLength(1);
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  it("asks for a jobs round at once for a status's author whose collections it asks to read", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    expect(await sql(t.store, "SELECT 1 FROM collection_syncs")).toHaveLength(1);
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  // A collection of a stored owner is stored as search stores it, its remote members' items queued for their checks,
  // due now, which the job rounds run: the look-up asks for one at once. One that queues none asks for none.
  it("asks for a jobs round at once for a collection whose items it queues for their checks", async () => {
    const t = await world();
    const browser = await signIn(t);
    const carol = await mastodonActor(t.web, "carol");
    for (const actor of [t.bob, carol]) {
      t.web.serve(actor.uri, withoutCollections(actor.document));
      expect((await lookUp(t, browser, actor.uri)).response.status).toBe(200);
    }
    expect(t.jobs).not.toHaveBeenCalled();
    const empty = collection(t.bob, []);
    t.web.serve(empty.id, { "@context": AS, ...empty });
    expect((await lookUp(t, browser, empty.id)).html).toContain(STRINGS.interact.notFound);
    expect(t.jobs).not.toHaveBeenCalled();
    const listed = collection(t.bob, [item(t.bob, carol)]);
    t.web.serve(listed.id, { "@context": AS, ...listed });
    expect((await lookUp(t, browser, listed.id)).html).toContain(STRINGS.interact.notFound);
    expect(await sql(t.store, "SELECT check_due_at FROM collection_items")).toEqual([{ check_due_at: NOW }]);
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  it("asks for no jobs round for a status's author naming no collection", async () => {
    const t = await world();
    const browser = await signIn(t);
    t.web.serve(t.bob.uri, withoutCollections(t.bob.document));
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    expect(await sql(t.store, "SELECT 1 FROM accounts WHERE uri = ?", t.bob.uri)).toHaveLength(1);
    expect(t.jobs).not.toHaveBeenCalled();
  });

  it("asks for a jobs round at once for an account it leaves with a pending move", async () => {
    const t = await world();
    const browser = await signIn(t);
    t.web.serve(t.bob.uri, { ...withoutCollections(t.bob.document), movedTo: DEST });
    const account = await lookUp(t, browser, t.bob.uri);
    expect(account.response.status).toBe(200);
    expect(await sql(t.store, "SELECT move_pending FROM accounts WHERE uri = ?", t.bob.uri)).toEqual([
      { move_pending: 1 },
    ]);
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  it("asks for a jobs round at once for a status's author it leaves with a pending move", async () => {
    const t = await world();
    const browser = await signIn(t);
    t.web.serve(t.bob.uri, { ...withoutCollections(t.bob.document), movedTo: DEST });
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    expect(await sql(t.store, "SELECT move_pending FROM accounts WHERE uri = ?", t.bob.uri)).toEqual([
      { move_pending: 1 },
    ]);
    expect(t.jobs).toHaveBeenCalledTimes(1);
  });

  // ID-7: the look-up's fetch of a status Kopje stores is applied as its author's Update, as search resolution's
  // (storeResolved; test/search-refetch.test.ts), Mastodon's ResolveURLService serving both.
  it("applies a newer version of a stored status it finds again", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    t.web.serve(note.id, { "@context": AS, ...note, content: "<p>the edit</p>", updated: "2026-10-11T13:00:00Z" });
    expect((await lookUp(t, browser, note.id)).html).toContain("the edit");
    expect(await sql(t.store, "SELECT content, edited_at FROM statuses WHERE uri = ?", note.id)).toEqual([
      { content: "<p>the edit</p>", edited_at: "2026-10-11T13:00:00.000Z" },
    ]);
  });

  // ID-2, ID-7: as search's (federation/resolve.ts ownDocument), a document another URL of the status's origin serves is
  // taken only as its id answers.
  it("updates nothing from another URL naming a stored status's id", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    const other = `${new URL(note.id).origin}/other`;
    t.web.serve(other, { "@context": AS, ...note, content: "<p>forged</p>", updated: "2026-10-11T13:00:00Z" });
    expect((await lookUp(t, browser, other)).html).toContain("the note");
    expect(await sql(t.store, "SELECT content, edited_at FROM statuses WHERE uri = ?", note.id)).toEqual([
      { content: "<p>the note</p>", edited_at: null },
    ]);
  });

  // As search's: a 410 finds nothing (resolve_url_service.rb:44), and the stored status stays.
  it("finds nothing for a stored status whose fetch answers 410, and keeps it", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    t.web.fail(note.id, 410);
    expect((await lookUp(t, browser, note.id)).html).toContain(STRINGS.interact.notFoundTitle);
    expect(await sql(t.store, "SELECT content FROM statuses WHERE uri = ?", note.id)).toEqual([
      { content: "<p>the note</p>" },
    ]);
  });

  // Mastodon's ResolveURLService without on_behalf_of (authorize_interactions_controller.rb:33) answers no stored
  // status after a failed fetch (resolve_url_service.rb:44), where search answers one after a 401, 403 or 404
  // (test/search-fallback.test.ts).
  it("shows no stored status after a failed fetch", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    expect((await lookUp(t, browser, note.id)).html).toContain("the note");
    for (const status of [401, 403, 404]) {
      t.web.fail(note.id, status);
      const from = t.web.fetched.length;
      expect((await lookUp(t, browser, note.id)).html, `${status}`).toContain(STRINGS.interact.notFoundTitle);
      expect(t.web.fetched.slice(from), `${status}`).toContain(note.id);
    }
    expect(await sql(t.store, "SELECT content FROM statuses WHERE uri = ?", note.id)).toEqual([
      { content: "<p>the note</p>" },
    ]);
  });

  // The stored account whose uri is the URL, after a server error or no answer only (resolve_url_service.rb:39-42).
  it("shows a stored account after 503", async () => {
    const t = await world();
    const browser = await signIn(t);
    const account = async () => {
      const { response, html } = await lookUp(t, browser, t.bob.uri);
      expect(response.status).toBe(200);
      return query(parseHtml(html), "form").some((f) => attr(f, "action") === "/authorize_interaction/follow")
        ? formOf(html, "/authorize_interaction/follow").get("uri")
        : null;
    };
    expect(await account()).toBe(t.bob.uri);
    t.web.fail(t.bob.uri, 503);
    expect(await account()).toBe(t.bob.uri);
    t.web.fail(t.bob.uri, 404);
    const from = t.web.fetched.length;
    expect(await account()).toBeNull();
    expect(t.web.fetched.slice(from)).toContain(t.bob.uri);
    expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", t.bob.uri)).toEqual([{ n: 1 }]);
  });
});

describe("POST /authorize_interaction/follow", () => {
  async function followed(t: World, browser: Browser, uri: string) {
    const { html } = await lookUp(t, browser, uri);
    const form = formOf(html, "/authorize_interaction/follow");
    return { form, follow: () => postForm(t, browser, "/authorize_interaction/follow", form) };
  }

  // The page's heading and its whole text, parsed once.
  async function outcome(response: Response): Promise<{ heading: string; page: string }> {
    expect(response.status).toBe(200);
    expect(headersOf(response)).toEqual(PRIVATE_HEADERS);
    const document = parseHtml(await response.text());
    return { heading: text(query(document, "h1")[0]!), page: text(document) };
  }

  it("requests a remote follow and wakes delivery at once; a second follow is already requested", async () => {
    const t = await world();
    const browser = await signIn(t);
    const { follow } = await followed(t, browser, servedNote(t).id);
    expect(t.doorbell).not.toHaveBeenCalled();
    const first = await follow();
    expect((await outcome(first)).heading).toBe("Follow requested");
    expect(t.doorbell).toHaveBeenCalledTimes(1);
    expect(await sql(t.store, "SELECT state FROM follows WHERE account_id = ?", t.aliceId)).toEqual([
      { state: "pending" },
    ]);
    const second = await follow();
    expect((await outcome(second)).heading).toBe("Follow requested");
    expect(t.doorbell).toHaveBeenCalledTimes(1);
  });

  it("tells apart followed, already requested, refused and not found", async () => {
    const t = await world();
    const browser = await signIn(t);
    // A local unlocked account, found by its actor URI in stored data (nothing is fetched for a local URL).
    const carolId = await seedAccount(t.store, { username: "carol", email: "carol@example.com" });
    const local = await followed(t, browser, `${ORIGIN}/ap/users/carol`);
    expect(t.web.fetched).toEqual([]);
    const page = await local.follow();
    // Each outcome names the account the Store followed, never the form's text.
    const following = await outcome(page);
    expect(following.page).toContain("You are following carol (@carol@kopje.test).");
    expect(following.heading).toBe("Following");
    expect(t.doorbell).toHaveBeenCalledTimes(1);

    const remote = await followed(t, browser, servedNote(t).id);
    await remote.follow();
    const again = await outcome(await remote.follow());
    expect(again.page).toMatch(/A follow request to .+ \(@bob@mastodon\.example\) is already waiting for approval\./);
    expect(t.doorbell).toHaveBeenCalledTimes(2);

    // carol blocks alice: refused, and nothing is woken.
    await sql(t.store, "DELETE FROM follows WHERE target_account_id = ?", carolId);
    await sql(t.store, "INSERT INTO blocks (account_id, target_account_id) VALUES (?, ?)", carolId, t.aliceId);
    const refused = await outcome(await local.follow());
    expect(refused.page).toContain("carol (@carol@kopje.test) cannot be followed from your account.");
    expect(refused.heading).toBe("Cannot follow");
    const missing = local.form;
    missing.set("account_id", "999999999999999999");
    const notFound = await postForm(t, browser, "/authorize_interaction/follow", missing);
    expect((await outcome(notFound)).heading).toBe("Not found");
    expect(t.doorbell).toHaveBeenCalledTimes(2);
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE target_account_id = ?", carolId)).toEqual([]);
  });

  // An account whose move is being resolved (accounts.move_pending) is held, as the follow API answers 503: nothing is
  // written and the jobs round that resolves the move is asked for. Once it settles with nothing, the follow goes on.
  it("tells a pending move apart and asks for the round that resolves it", async () => {
    const t = await world();
    const browser = await signIn(t);
    t.web.serve(t.bob.uri, { ...t.bob.document, movedTo: "https://other.example/users/dest" });
    const { follow } = await followed(t, browser, t.bob.uri);
    expect(t.jobs).toHaveBeenCalledTimes(1);
    const held = await outcome(await follow());
    expect(held.page).toMatch(/This server is still checking .+ \(@bob@mastodon\.example\)\. Try again in a moment\./);
    expect(held.heading).toBe("Checking the account");
    expect(t.jobs).toHaveBeenCalledTimes(2);
    expect(t.doorbell).not.toHaveBeenCalled();
    expect(await sql(t.store, "SELECT 1 FROM follows WHERE account_id = ?", t.aliceId)).toEqual([]);
    await sql(t.store, "UPDATE accounts SET move_pending = 0 WHERE uri = ?", t.bob.uri);
    expect((await outcome(await follow())).heading).toBe("Follow requested");
    expect(t.jobs).toHaveBeenCalledTimes(2);
    expect(t.doorbell).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing, null or foreign Origin and a missing or wrong token, writing and waking nothing", async () => {
    const t = await world();
    const browser = await signIn(t);
    const other = await signIn(t);
    const { form } = await followed(t, browser, servedNote(t).id);
    const otherForm = (await followed(t, other, servedNote(t).id)).form;
    const before = await everyRow(t.store);
    const withToken = (csrf: string | null) => {
      const fields = new URLSearchParams(form);
      fields.delete("csrf");
      if (csrf !== null) {
        fields.set("csrf", csrf);
      }
      return fields;
    };
    const refusals: [string, URLSearchParams, string | null][] = [
      ["no origin", form, null],
      ["null origin", form, "null"],
      ["foreign origin", form, "https://evil.example"],
      ["no token", withToken(null), ORIGIN],
      ["wrong token", withToken("x".repeat(43)), ORIGIN],
      ["another session’s token", withToken(otherForm.get("csrf")), ORIGIN],
    ];
    for (const [name, fields, origin] of refusals) {
      const response = await postForm(t, browser, "/authorize_interaction/follow", fields, origin);
      expect(response.status, name).toBe(403);
    }
    expect(await everyRow(t.store)).toBe(before);
    expect(t.doorbell).not.toHaveBeenCalled();
    // The guard ran: the form as emitted follows.
    expect((await postForm(t, browser, "/authorize_interaction/follow", form)).status).toBe(200);
    expect(t.doorbell).toHaveBeenCalledTimes(1);
  });

  it("sends a session without write:follows, or none, to sign in and back to the look-up", async () => {
    const t = await world();
    const browser = await signIn(t);
    const note = servedNote(t);
    const { form } = await followed(t, browser, note.id);
    const back = `/login?${new URLSearchParams({ return: "/authorize_interaction", interaction: note.id }).toString()}`;
    const signedOut = await t.request("/authorize_interaction/follow", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect([signedOut.status, signedOut.headers.get("location")]).toEqual([303, back]);
    await sql(
      t.store,
      "UPDATE oauth_tokens SET scopes = 'read:accounts write:accounts write:media' WHERE token_hash = ?",
      await sha256Hex(browser.session),
    );
    const before = await everyRow(t.store);
    const stale = await postForm(t, browser, "/authorize_interaction/follow", form);
    expect([stale.status, stale.headers.get("location")]).toEqual([303, back]);
    expect(await everyRow(t.store)).toBe(before);
    expect(t.doorbell).not.toHaveBeenCalled();
  });
});

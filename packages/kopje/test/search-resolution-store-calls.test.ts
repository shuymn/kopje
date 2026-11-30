import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { seedAccount, sql } from "./api-helpers";
import { countingStore, harness, NOW, seedInstanceKey } from "./app-helpers";
import { blockDomain } from "./domain-block-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD } from "./helpers";
import { LOCAL, MASTODON, mastodonActor, type RemoteWeb, serveWebFinger } from "./inbox-helpers";
import { ALICE, AS, mastodonNote, setup, type Setup } from "./inbox-status-helpers";

// The Store calls of a resolving search (GET /api/v2/search and GET /api/v1/accounts/search with resolve=true): after
// the host check's domain read that every API request makes (instanceDomain, WEB-6), one read before any network work
// (Store.resolutionGate: the token, the domain and the first request's preparation, or a refusal), then the reads whose
// timing is the guarantee (docs/engineering.md, "How a request talks to the Store"). A URL query reads the URL's
// revision before its probe (a stored actor's id is resolved as that actor, resolve.ts resolveUrl).

const WEBFINGER = `${MASTODON}/.well-known/webfinger?resource=${encodeURIComponent("acct:bob@mastodon.example")}`;
const INSTANCE_KEY = `${LOCAL}/actor#main-key`;

// The fetches a test holds and the requests it leaves running, released and settled after each test, also when an
// assertion failed before the test released them (docs/engineering.md, "Tests").
const holds: { release: () => void }[] = [];
const outstanding: Promise<unknown>[] = [];
afterEach(async () => {
  for (const held of holds.splice(0)) {
    held.release();
  }
  await Promise.allSettled(outstanding.splice(0));
});
function hold(t: Setup, url: string) {
  const held = t.web.hold(url);
  holds.push(held);
  return held;
}
function track<T>(request: Promise<T>): Promise<T> {
  outstanding.push(request);
  return request;
}

// The app over the counted Store, its fetches through `web`, each DNS check recorded.
function counted(t: Setup, web: RemoteWeb = t.web, env: Record<string, unknown> = {}) {
  const counting = countingStore(t.store);
  const dns: string[] = [];
  const loader = {
    fetch: web.fetch,
    checkHost: (url: URL) => {
      dns.push(url.hostname);
      return Promise.resolve();
    },
  };
  const h = harness(counting.stub, env, BUILD, { keygen: fixtureKeyGen, loader }, () => NOW);
  const request = (path: string, token: string = t.tokens.alice) =>
    h.request(path, { headers: { authorization: `Bearer ${token}` } });
  // The request's own calls: the day's activity stamp is a session write made after the answer (mastodon/activity.ts).
  const calls = () => counting.calls.filter((name) => name !== "noteActivity");
  return { records: counting.records, calls, dns, request };
}

// bob, his status and his WebFinger, served; the instance key stored unless cold.
async function world(cold: boolean) {
  const t = await setup();
  const bob = await mastodonActor(t.web, "bob");
  const note = mastodonNote(bob);
  t.web.serve(note.id, { "@context": AS, ...note });
  serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
  if (cold) {
    await sql(t.store, "DELETE FROM instance_settings WHERE name = 'instance_actor_key'");
  } else {
    await seedInstanceKey(t.store);
  }
  return { t, bob, note };
}

const ADDRESS = encodeURIComponent("bob@mastodon.example");

// The gate's answer among a request's recorded Store calls.
function gateOf(records: ReturnType<typeof countingStore>["records"]) {
  const gate = records.find((record) => record.name === "resolutionGate");
  expect(gate?.settled).toBe(true);
  return gate!.answer as { status: string; value?: { prefetch: unknown } };
}

describe("Store calls of a resolving search", () => {
  for (const cold of [false, true]) {
    const key = cold ? "a missing instance key" : "a warm instance key";
    const ensure = cold ? ["ensureInstanceActorKey"] : [];

    it(`resolves a status URL in ${6 + ensure.length} calls, with ${key}`, async () => {
      const { t, bob, note } = await world(cold);
      const c = counted(t);
      const response = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`);
      expect(response.status).toBe(200);
      expect((await response.json<{ statuses: unknown[] }>()).statuses).toHaveLength(1);
      // The URL is read as a stored actor's id first, then the author's state; the author's handle is confirmed by
      // WebFinger, whose policy read follows the spent verdict (NET-1).
      expect(c.calls()).toEqual([
        "instanceDomain",
        "resolutionGate",
        "actorState",
        ...ensure,
        "actorState",
        "fetchRefused",
        "resolveSearch",
      ]);
      expect(gateOf(c.records)).toMatchObject({
        status: "ok",
        value: {
          refused: null,
          prefetch: { signer: { username: null }, ticket: { host: "mastodon.example", refused: false } },
        },
      });
      expect(t.web.fetched).toEqual([note.id, bob.uri, WEBFINGER]);
      expect(t.web.signers).toEqual([INSTANCE_KEY, INSTANCE_KEY, "unsigned"]);
    });

    for (const [endpoint, path, search] of [
      ["v2", `/api/v2/search?resolve=true&q=${ADDRESS}`, "search"],
      ["v1", `/api/v1/accounts/search?resolve=true&q=${ADDRESS}`, "searchAccounts"],
    ] as const) {
      it(`resolves an address on ${endpoint} in ${6 + ensure.length} calls, with ${key}`, async () => {
        const { t, bob } = await world(cold);
        const c = counted(t);
        expect((await c.request(path)).status).toBe(200);
        // The policy read before the confirming WebFinger follows an awaited response, so it stays separate.
        expect(c.calls()).toEqual([
          "instanceDomain",
          "resolutionGate",
          "actorState",
          ...ensure,
          "fetchRefused",
          "resolveSearch",
          search,
        ]);
        expect(t.web.fetched).toEqual([WEBFINGER, bob.uri, WEBFINGER]);
        expect(t.web.signers).toEqual(["unsigned", INSTANCE_KEY, "unsigned"]);
        expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ n: 1 }]);
      });
    }
  }

  it("stops before the actor fetch for a block committed while the WebFinger response was awaited (VIS-30)", async () => {
    const { t, bob } = await world(false);
    const c = counted(t);
    const held = hold(t, WEBFINGER);
    const response = track(c.request(`/api/v1/accounts/search?resolve=true&q=${ADDRESS}`));
    await held.reached;
    await blockDomain(t.store, "mastodon.example");
    held.release();
    expect((await response).status).toBe(200);
    // The guarded branch ran: the revision read after the response carried the block's verdict for the actor's host.
    expect(c.records.find((record) => record.name === "actorState")?.answer).toEqual({
      state: { revision: null, handle: null },
      ticket: { host: "mastodon.example", refused: true },
    });
    expect(c.calls()).toEqual(["instanceDomain", "resolutionGate", "actorState", "resolveSearch", "searchAccounts"]);
    expect(t.web.fetched).toEqual([WEBFINGER]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ n: 0 }]);
  });
});

describe("a resolving search whose JSON-LD context cache write is refused", () => {
  // Fedify's kvCache swallows a failed cache write, and search goes on as it does: only the mention resolver records
  // such a refusal and stops (createRemoteLoaders' recordContextRefusal, OPS-8).
  it("still answers the account", async () => {
    const { t, bob } = await world(false);
    const context = "https://contexts.example/ns.jsonld";
    t.web.serve(context, { "@context": { kopjeTest: "https://contexts.example/ns#kopjeTest" } }, "application/ld+json");
    bob.document["@context"] = [...(bob.document["@context"] as unknown[]), context];
    t.web.serve(bob.uri, bob.document);
    const c = countingStore(t.store);
    let refused = 0;
    const failing = new Proxy(c.stub, {
      get: (target, name) =>
        name === "kvSet" && refused++ === 0
          ? () => Promise.reject(Object.assign(new Error("Durable Object is overloaded"), { overloaded: true }))
          : (Reflect.get(target, name) as unknown),
    });
    const h = harness(failing, {}, BUILD, { keygen: fixtureKeyGen, loader: t.web.loader });
    const response = await h.request(`/api/v2/search?resolve=true&q=${ADDRESS}`, {
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(response.status).toBe(200);
    expect((await response.json<{ accounts: { acct: string }[] }>()).accounts.map((a) => a.acct)).toEqual([
      "bob@mastodon.example",
    ]);
    // The guarded branch ran: the context was fetched and its cache write refused.
    expect(t.web.fetched).toContain(context);
    expect(refused).toBeGreaterThan(0);
    expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ n: 1 }]);
  });
});

// SearchService#call (Mastodon 4.7.5, search_service.rb:11-21) for a resolving search (#1706): a limit of 0 answers
// nothing and resolves nothing; the offset counts only with a type; a URL is answered by its lookup alone, and one
// whose answer is empty whatever it finds fetches nothing (docs/mastodon-deviations.md, Search); an address is resolved
// only when accounts are searched.
describe("the limit, offset and type of a resolving search", () => {
  const NOTHING = { accounts: [], statuses: [], hashtags: [], collections: [] };

  // erin's display name holds the URL, so the plain search would find her for the URL query.
  async function typedWorld() {
    const { t, bob, note } = await world(false);
    await seedAccount(t.store, { username: "erin", displayName: note.id });
    return { t, bob, note, url: encodeURIComponent(note.id) };
  }

  it("answers a limit of 0 with nothing, after one credential check and no fetch", async () => {
    const { t, url } = await typedWorld();
    const c = counted(t);
    for (const query of [url, ADDRESS, "erin"]) {
      const response = await c.request(`/api/v2/search?resolve=true&limit=0&q=${query}`);
      expect(await response.json()).toEqual(NOTHING);
    }
    expect(c.calls()).toEqual(Array.from({ length: 3 }, () => ["instanceDomain", "checkCredential"]).flat());
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
  });

  it("resolves a URL at any offset without a type, and answers it alone", async () => {
    const { t, note } = await typedWorld();
    const c = counted(t);
    const response = await c.request(`/api/v2/search?resolve=true&offset=1&q=${encodeURIComponent(note.id)}`);
    const body = await response.json<{ accounts: unknown[]; statuses: { uri: string }[] }>();
    expect([body.accounts, body.statuses.map((s) => s.uri)]).toEqual([[], [note.id]]);
    expect(c.calls()).not.toContain("search");
  });

  it("fetches nothing for a URL whose answer is empty whatever it finds (Q3)", async () => {
    const { t, note, url } = await typedWorld();
    const c = counted(t);
    for (const extra of ["&type=statuses&offset=1", "&type=hashtags", "&type=lists"]) {
      const response = await c.request(`/api/v2/search?resolve=true${extra}&q=${url}`);
      expect([extra, await response.json()]).toEqual([extra, NOTHING]);
    }
    expect(c.calls()).toEqual(Array.from({ length: 3 }, () => ["instanceDomain", "checkCredential"]).flat());
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
    // The guarded branch: at offset 0 with type=statuses, the same URL is fetched and found.
    const found = await c.request(`/api/v2/search?resolve=true&type=statuses&q=${url}`);
    expect((await found.json<{ statuses: { uri: string }[] }>()).statuses.map((s) => s.uri)).toEqual([note.id]);
    expect(t.web.fetched).toContain(note.id);
  });

  it("resolves an address only when accounts are searched", async () => {
    const { t, bob } = await typedWorld();
    const c = counted(t);
    for (const type of ["statuses", "hashtags"]) {
      const response = await c.request(`/api/v2/search?resolve=true&type=${type}&q=${ADDRESS}`);
      expect(response.status).toBe(200);
    }
    expect(c.calls()).toEqual(["instanceDomain", "search", "instanceDomain", "search"]);
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
    // The guarded branch: with type=accounts, the address is resolved.
    const accounts = await c.request(`/api/v2/search?resolve=true&type=accounts&q=${ADDRESS}`);
    expect((await accounts.json<{ accounts: { acct: string }[] }>()).accounts.map((a) => a.acct)).toEqual([
      "bob@mastodon.example",
    ]);
    expect(t.web.fetched).toEqual([WEBFINGER, bob.uri, WEBFINGER]);
  });
});

// #1589's D3: an address a collection route serves on the instance's domain is Kopje's own. The Store answers it
// (resolvedCollection), deciding by the routes' one parser (platform/collection-address.ts), and the search resolves
// nothing further, whatever collection it names (none here): the page, over https or http, and the FeaturedCollection,
// bare, with an extension or with a format in its query.
describe("a resolving search for a collection route on the instance's domain", () => {
  it("is answered by the Store's lookup alone, for every address a collection route serves", async () => {
    const { t } = await world(false);
    const c = counted(t);
    const id = "500000000000000099";
    const route = `${LOCAL}/ap/users/alice/collections/${id}`;
    const urls = [`${LOCAL}/collections/${id}`, `http://kopje.test/collections/${id}`, route, `${route}.json`];
    urls.push(`${route}?format=json`);
    const answers = [];
    for (const url of urls) {
      const response = await c.request(`/api/v2/search?resolve=true&type=collections&q=${encodeURIComponent(url)}`);
      answers.push(await response.json<{ collections: unknown[] }>());
    }
    expect(answers.map((answer) => answer.collections)).toEqual(urls.map(() => []));
    expect(c.calls()).toEqual(urls.flatMap(() => ["instanceDomain", "resolvedCollection"]));
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
  });

  // #1815: a scheme without `//` is no URL query (SearchService#url_query?), so a local collection's id or route spelled
  // so is answered by the plain search, with no collection, no lookup and no fetch; spelled with `//`, by the lookup.
  it("answers a collection's address spelled without // with the plain search", async () => {
    const { t } = await world(false);
    const id = "500000000000000001";
    await sql(
      t.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
			VALUES (?, ?, 1, 'c', 0, 1, ?3, ?3)`,
      id,
      ALICE,
      new Date(NOW).toISOString(),
    );
    const c = counted(t);
    const queries = [
      `https:kopje.test/collections/${id}`,
      `https:kopje.test/ap/users/alice/collections/${id}`,
      `HTTPS:kopje.test/collections/${id}`,
      `https:/kopje.test/collections/${id}`,
      `https:\\\\kopje.test\\collections\\${id}`,
    ];
    for (const q of queries) {
      const response = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(q)}`);
      expect([q, response.status, (await response.json<{ collections: unknown[] }>()).collections]).toEqual([
        q,
        200,
        [],
      ]);
    }
    expect(c.calls()).toEqual(queries.flatMap(() => ["instanceDomain", "search"]));
    expect(c.records.filter((r) => r.name === "search").map((r) => (r.args[1] as { query: string }).query)).toEqual(
      queries,
    );
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
    // The guarded branch: written with //, the Store's lookup answers the collection.
    const found = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(`${LOCAL}/collections/${id}`)}`);
    expect((await found.json<{ collections: { id: string }[] }>()).collections.map((x) => x.id)).toEqual([id]);
    expect(c.calls().slice(-2)).toEqual(["instanceDomain", "resolvedCollection"]);
  });
});

// The decision of #1458: resolution stops before any signer read, DNS check or fetch while the Store does not accept
// writes or the env's MAINTENANCE is not off, and the search answers as without resolve=true.
describe("a resolving search refused before any network work", () => {
  const flags = {
    "the Store readonly": (t: Setup) => t.store.setMaintenance(BUILD, true),
    "an unpublished import": (t: Setup) =>
      runInDurableObject(t.store, (_instance, state) => {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO kopje_state (name, value) VALUES ('unpublished', ?)",
          JSON.stringify({ at: NOW, import: "import-1" }),
        );
      }),
  };

  // carol's display name holds the address, so the plain search finds her and resolution would find bob first.
  async function refusedWorld() {
    const { t, bob, note } = await world(false);
    await seedAccount(t.store, { username: "carol", displayName: "bob@mastodon.example" });
    return { t, bob, note };
  }

  for (const [name, refuse] of Object.entries(flags)) {
    it(`answers the plain search under ${name}, the gate refusing with nothing prepared`, async () => {
      const { t, note } = await refusedWorld();
      await refuse(t);
      const c = counted(t);
      const v1 = await c.request(`/api/v1/accounts/search?resolve=true&q=${ADDRESS}`);
      expect((await v1.json<{ acct: string }[]>()).map((a) => a.acct)).toEqual(["carol"]);
      const v2 = await c.request(`/api/v2/search?resolve=true&type=accounts&q=${ADDRESS}`);
      expect((await v2.json<{ accounts: { acct: string }[] }>()).accounts.map((a) => a.acct)).toEqual(["carol"]);
      const url = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`);
      expect(url.status).toBe(200);
      expect(c.calls()).toEqual([
        "instanceDomain",
        "resolutionGate",
        "searchAccounts",
        "instanceDomain",
        "resolutionGate",
        "search",
        "instanceDomain",
        "resolutionGate",
        "search",
      ]);
      const reason = name === "the Store readonly" ? "maintenance" : "unpublished";
      for (const record of c.records.filter((r) => r.name === "resolutionGate")) {
        expect(record.answer).toEqual({ status: "ok", value: { refused: reason } });
      }
      expect([t.web.fetched, c.dns]).toEqual([[], []]);
    });

    // An instance key that cannot be parsed: a read of it (readInstanceKey, the signer's) throws, so an answer shows
    // that the refused gate never read it.
    it(`reads no signer under ${name}: the refusal is decided before the preparation`, async () => {
      const { t, note } = await refusedWorld();
      await sql(t.store, "UPDATE instance_settings SET value = 'not json' WHERE name = 'instance_actor_key'");
      const c = counted(t);
      const path = `/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`;
      // The guarded branch: with writes admitted, the gate reads the key, and the request fails on it.
      expect((await c.request(path)).status).toBe(500);
      await refuse(t);
      expect((await c.request(path)).status).toBe(200);
      expect(c.records.filter((r) => r.name === "resolutionGate").map((r) => r.error === undefined)).toEqual([
        false,
        true,
      ]);
      expect([t.web.fetched, c.dns]).toEqual([[], []]);
    });
  }

  // The Store comes to refuse writes while the last response is awaited: the final store is refused, and the search
  // answers as the plain search does, judging the token again at its own time.
  describe("refused while resolving", () => {
    async function heldWorld() {
      const { t, bob, note } = await refusedWorld();
      // erin's display name holds the URL, so the plain search finds her for the URL query.
      await seedAccount(t.store, { username: "erin", displayName: note.id });
      return { t, bob, note };
    }
    const during = async (t: Setup, url: string, path: string) => {
      const c = counted(t);
      const held = hold(t, url);
      const response = track(c.request(path));
      await held.reached;
      await t.store.setMaintenance(BUILD, true);
      held.release();
      return { c, response: await response };
    };

    it("answers a v2 URL query with the plain search", async () => {
      const { t, bob, note } = await heldWorld();
      const { c, response } = await during(t, bob.uri, `/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`);
      expect(response.status).toBe(200);
      const body = await response.json<{ accounts: { acct: string }[]; statuses: unknown[] }>();
      expect([body.accounts.map((a) => a.acct), body.statuses]).toEqual([["erin"], []]);
      expect(c.calls()).toEqual([
        "instanceDomain",
        "resolutionGate",
        "actorState",
        "actorState",
        "fetchRefused",
        "resolveSearch",
        "search",
      ]);
      expect(t.web.fetched).toEqual([note.id, bob.uri, WEBFINGER]);
    });

    for (const [endpoint, path] of [
      ["v2", `/api/v2/search?resolve=true&type=accounts&q=${ADDRESS}`],
      ["v1", `/api/v1/accounts/search?resolve=true&q=${ADDRESS}`],
    ] as const) {
      it(`answers a ${endpoint} address query with the plain search`, async () => {
        const { t, bob } = await heldWorld();
        const { response } = await during(t, bob.uri, path);
        const body = await response.json<{ accounts: { acct: string }[] } | { acct: string }[]>();
        const accounts = Array.isArray(body) ? body : body.accounts;
        expect([response.status, accounts.map((a) => a.acct)]).toEqual([200, ["carol"]]);
        expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ n: 0 }]);
      });
    }

    // Only a write refusal falls back: a Store that fails a read while resolving fails the request (503), the plain
    // search not hiding it, though its own call would succeed.
    it("answers 503 when a read fails transiently while resolving, on a v2 URL query", async () => {
      const { t, note } = await heldWorld();
      const c = countingStore(t.store);
      const failing = new Proxy(c.stub, {
        get: (target, name) =>
          name === "actorState"
            ? () => Promise.reject(Object.assign(new Error("Durable Object is overloaded"), { overloaded: true }))
            : (Reflect.get(target, name) as unknown),
      });
      const h = harness(failing, {}, BUILD, { keygen: fixtureKeyGen, loader: t.web.loader });
      const response = await h.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`, {
        headers: { authorization: `Bearer ${t.tokens.alice}` },
      });
      expect(response.status).toBe(503);
      // The guarded branch ran: the gate passed, and the URL's read before its probe failed.
      expect(c.calls.filter((name) => name !== "noteActivity")).toEqual(["instanceDomain", "resolutionGate"]);
      expect(t.web.fetched).toEqual([]);
    });

    it("refuses a token that expired in that window, on a v2 URL query (AUTH-1)", async () => {
      const clock = { now: NOW };
      const { t, bob, note } = await heldWorld();
      await sql(
        t.store,
        "UPDATE oauth_tokens SET expires_at = ? WHERE account_id = ?",
        new Date(NOW + 60_000).toISOString(),
        ALICE,
      );
      const c = countingStore(t.store);
      const h = harness(c.stub, {}, BUILD, { keygen: fixtureKeyGen, loader: t.web.loader }, () => clock.now);
      const held = hold(t, bob.uri);
      const response = track(
        h.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`, {
          headers: { authorization: `Bearer ${t.tokens.alice}` },
        }),
      );
      await held.reached;
      await t.store.setMaintenance(BUILD, true);
      clock.now = NOW + 120_000;
      held.release();
      expect((await response).status).toBe(401);
      expect(c.calls.filter((name) => name !== "noteActivity")).toEqual([
        "instanceDomain",
        "resolutionGate",
        "actorState",
        "actorState",
        "fetchRefused",
        "resolveSearch",
        "search",
      ]);
    });
  });

  it("answers an invalid token 401 under the Store readonly: the gate judges the token first", async () => {
    const { t, note } = await refusedWorld();
    await t.store.setMaintenance(BUILD, true);
    const c = counted(t);
    const url = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`, "not-a-token");
    expect(url.status).toBe(401);
    expect(c.records.map((record) => [record.name, record.answer])).toEqual([
      ["instanceDomain", "kopje.test"],
      ["resolutionGate", { status: "unauthenticated" }],
    ]);
  });

  // MAINTENANCE=full answers every API request 503 before its handler (app.ts, the maintenance gate).
  it("answers the plain search under the env's MAINTENANCE=readonly, with no gate read", async () => {
    const { t, note } = await refusedWorld();
    const c = counted(t, t.web, { MAINTENANCE: "readonly" });
    const v1 = await c.request(`/api/v1/accounts/search?resolve=true&q=${ADDRESS}`);
    expect([v1.status, (await v1.json<{ acct: string }[]>()).map((a) => a.acct)]).toEqual([200, ["carol"]]);
    const v2 = await c.request(`/api/v2/search?resolve=true&type=accounts&q=${ADDRESS}`);
    expect((await v2.json<{ accounts: { acct: string }[] }>()).accounts.map((a) => a.acct)).toEqual(["carol"]);
    expect((await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`)).status).toBe(200);
    expect(c.calls()).toEqual([
      "instanceDomain",
      "searchAccounts",
      "instanceDomain",
      "search",
      "instanceDomain",
      "search",
    ]);
    expect([t.web.fetched, c.dns]).toEqual([[], []]);
  });

  it("answers an invalid token 401 under the env's MAINTENANCE=readonly, from the plain search", async () => {
    const { t, note } = await refusedWorld();
    const c = counted(t, t.web, { MAINTENANCE: "readonly" });
    const url = await c.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`, "not-a-token");
    expect(url.status).toBe(401);
    expect(c.calls()).toEqual(["instanceDomain", "search"]);
  });

  it("resolves once writes are admitted again (the guard ran)", async () => {
    const { t, bob } = await refusedWorld();
    await t.store.setMaintenance(BUILD, true);
    await t.store.setMaintenance(BUILD, false);
    const c = counted(t);
    const v1 = await c.request(`/api/v1/accounts/search?resolve=true&q=${ADDRESS}`);
    expect((await v1.json<{ acct: string }[]>()).map((a) => a.acct)).toEqual(["bob@mastodon.example", "carol"]);
    expect(t.web.fetched).toContain(bob.uri);
  });
});

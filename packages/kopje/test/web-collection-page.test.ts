import { describe, expect, it } from "vitest";

import { type ApiHarness, seedAccount, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { community, post } from "./status-helpers";
import { attr, one, parseHtml, query, text } from "./web-dom";
import { countedHarness } from "./web-helpers";

// R45, VIS-4.

const T = "2026-10-11T00:00:00.000Z";
const collectionId = (n: number) => String(500000000000000000n + BigInt(n));
const itemId = (n: number) => String(600000000000000000n + BigInt(n));

async function seedCollection(h: ApiHarness, owner: string, n: number, fields: Record<string, unknown> = {}) {
  const local = (await sql(h.store, "SELECT 1 FROM local_accounts WHERE account_id = ?", owner)).length;
  const row = {
    id: collectionId(n),
    account_id: owner,
    local,
    name: `c${n}`,
    sensitive: 0,
    discoverable: 1,
    uri: local === 1 ? null : `https://remote.example/c/${n}`,
    created_at: T,
    updated_at: T,
    ...fields,
  };
  const keys = Object.keys(row);
  await sql(
    h.store,
    `INSERT INTO collections (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    ...(Object.values(row) as SqlStorageValue[]),
  );
  return row.id;
}

async function seedItem(h: ApiHarness, collection: string, n: number, member: string, position: number, state = 1) {
  await sql(
    h.store,
    `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
    itemId(n),
    collection,
    member,
    state,
    position,
    T,
    T,
  );
}

const suspend = (h: ApiHarness, id: string) =>
  sql(h.store, "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?", new Date(NOW).toISOString(), id);

async function page(h: ApiHarness, id: string) {
  const response = await h.request(`/collections/${id}`);
  const html = await response.text();
  return { status: response.status, html, doc: parseHtml(html) };
}

function metas(doc: ReturnType<typeof parseHtml>): Record<string, string | null> {
  const named: Record<string, string | null> = {};
  for (const meta of query(doc, "meta")) {
    const key = attr(meta, "name") ?? attr(meta, "property");
    if (key !== null && key !== "viewport" && key !== "color-scheme") {
      named[key] = attr(meta, "content");
    }
  }
  return named;
}

const rows = (doc: ReturnType<typeof parseHtml>) =>
  query(doc, "ul", "accounts").flatMap((list) =>
    query(list, "li").map((li) => attr(query(li, "a", "name")[0]!, "href")),
  );

async function world() {
  const h = await community(["alice", "bob", "carol", "dave"]);
  const { alice, bob, carol, dave } = h.users;
  return { h, alice: alice.id, bob: bob.id, carol: carol.id, dave: dave.id };
}

describe("a local collection's page", () => {
  it("serves a local collection to an anonymous reader, discoverable or not", async () => {
    const { h, alice, bob, carol } = await world();
    const id = await seedCollection(h, alice, 1, {
      name: "Walkers",
      description: "People who walk",
      tag: "Walks",
      discoverable: 0,
    });
    await seedItem(h, id, 1, carol, 2);
    await seedItem(h, id, 2, bob, 1);
    const { status, doc } = await page(h, id);
    expect(status).toBe(200);
    expect(text(one(doc, "title"))).toBe("Walkers");
    expect(text(one(doc, "h1"))).toBe("Walkers");
    const owner = query(one(doc, "main"), "div", "who")[0]!;
    expect([text(one(owner, "span", "handle")), attr(one(owner, "a", "name"), "href")]).toEqual([
      "@alice@kopje.test",
      "/@alice",
    ]);
    expect(query(doc, "p").some((p) => text(p) === "People who walk")).toBe(true);
    const tag = query(doc, "a").find((a) => text(a) === "#walks")!;
    expect(attr(tag, "href")).toBe("/tags/walks");
    expect(rows(doc)).toEqual(["/@bob", "/@carol"]);
    expect(text(query(doc, "h2").find((h2) => text(h2) === "Accounts")!)).toBe("Accounts");
    expect(query(doc, "details")).toEqual([]);
    expect(query(doc, "script")).toEqual([]);
    const alternates = query(doc, "link")
      .filter((link) => attr(link, "rel") === "alternate")
      .map((link) => [attr(link, "type"), attr(link, "href")]);
    expect(alternates).toEqual([["application/activity+json", `https://kopje.test/ap/users/alice/collections/${id}`]]);
  });

  it("links its hashtag exactly when the hashtag page serves it", async () => {
    const { h, alice } = await world();
    const id = await seedCollection(h, alice, 1, { tag: "_\u0301_" });
    expect(await sql(h.store, "SELECT tag FROM collections WHERE id = ?", id)).toEqual([{ tag: "_\u0301_" }]);
    const hashtag = async () => {
      const { status, doc } = await page(h, id);
      expect(status).toBe(200);
      const shown = query(doc, "p").filter((p) => text(p) === "#__");
      expect(shown).toHaveLength(1);
      return query(shown[0]!, "a").map((a) => attr(a, "href"));
    };
    expect(await hashtag()).toEqual([]);
    expect((await h.request("/tags/__")).status).toBe(404);
    await post(h, h.users.alice, { status: "#_\u0301_ walking" });
    expect(await hashtag()).toEqual(["/tags/__"]);
    expect((await h.request("/tags/__")).status).toBe(200);
  });

  it("leaves out what R45 hides from an anonymous reader", async () => {
    const { h, alice, bob, carol, dave } = await world();
    const id = await seedCollection(h, alice, 1);
    await seedItem(h, id, 1, bob, 1);
    await seedItem(h, id, 2, carol, 2, 0);
    await seedItem(h, id, 3, dave, 3);
    await suspend(h, dave);
    const { status, doc } = await page(h, id);
    expect(status).toBe(200);
    expect(rows(doc)).toEqual(["/@bob"]);
    const empty = await seedCollection(h, alice, 2);
    await seedItem(h, empty, 4, carol, 1, 0);
    const none = await page(h, empty);
    expect([rows(none.doc), query(none.doc, "p").some((p) => text(p) === "No accounts yet.")]).toEqual([[], true]);
  });

  it("answers 404 for an unknown id or a remote collection, and 410 for a suspended owner's", async () => {
    const { h, alice, carol } = await world();
    const remote = await seedAccount(h.store, { username: "erin", domain: "remote.example" });
    const theirs = await seedCollection(h, remote, 1);
    const suspended = await seedCollection(h, carol, 3);
    const served = await seedCollection(h, alice, 4);
    await suspend(h, carol);
    const missing = await (await h.request("/@nobody")).text();
    const gone = await (await h.request("/@carol")).text();
    for (const path of [
      `/collections/${collectionId(99)}`,
      `/collections/${theirs}`,
      "/collections/x",
      `/collections/${served}/x`,
    ]) {
      const response = await h.request(path);
      expect([path, response.status, await response.text()]).toEqual([path, 404, missing]);
    }
    const response = await h.request(`/collections/${suspended}`);
    expect([response.status, await response.text()]).toEqual([410, gone]);
    expect((await page(h, served)).status).toBe(200);
  });

  it("keeps a sensitive collection's description and members behind a disclosure, and out of the head", async () => {
    const { h, alice, bob } = await world();
    const open = await seedCollection(h, alice, 1, { name: "Open", description: "Seen", language: "de" });
    const closed = await seedCollection(h, alice, 2, { name: "Closed", description: "Hidden", sensitive: 1 });
    await seedItem(h, open, 1, bob, 1);
    await seedItem(h, closed, 2, bob, 1);
    const shown = await page(h, open);
    expect(metas(shown.doc)).toEqual({
      robots: "noindex, noarchive",
      description: "Seen",
      "og:site_name": "kopje.test",
      "og:type": "website",
      "og:title": "Open",
      "og:description": "Seen",
      "og:url": `https://kopje.test/collections/${open}`,
      "og:locale": "de",
    });
    expect(query(shown.doc, "details")).toEqual([]);
    const hidden = await page(h, closed);
    expect(metas(hidden.doc)).toEqual({
      robots: "noindex, noarchive",
      "og:site_name": "kopje.test",
      "og:type": "website",
      "og:title": "Closed",
      "og:url": `https://kopje.test/collections/${closed}`,
    });
    const details = one(hidden.doc, "details", "cw");
    expect(attr(details, "open")).toBeNull();
    expect(text(one(details, "span", "spoiler"))).toBe("Sensitive content");
    expect(query(details, "p").some((p) => text(p) === "Hidden")).toBe(true);
    expect(query(details, "ul", "accounts")).toHaveLength(1);
    expect(
      query(hidden.doc, "link")
        .filter((l) => attr(l, "rel") === "canonical")
        .map((l) => attr(l, "href")),
    ).toEqual([`https://kopje.test/collections/${closed}`]);
  });

  it("marks the name and description with the collection's language, and the page with the UI's", async () => {
    const { h, alice } = await world();
    const known = await seedCollection(h, alice, 1, { description: "d", language: "ja" });
    const unknown = await seedCollection(h, alice, 2, { description: "d" });
    for (const [id, lang] of [
      [known, "ja"],
      [unknown, ""],
    ] as const) {
      const { doc } = await page(h, id);
      const description = query(doc, "p").find((p) => text(p) === "d")!;
      expect([attr(one(doc, "html"), "lang"), attr(one(doc, "h1"), "lang"), attr(description, "lang")]).toEqual([
        "en",
        lang,
        lang,
      ]);
    }
  });

  it("asks every collection page not to be indexed or archived, as Mastodon's", async () => {
    const { h, alice } = await world();
    const variants = [{ description: "d", language: "de" }, { description: "d", sensitive: 1 }, {}];
    for (const [n, fields] of variants.entries()) {
      const { status, doc } = await page(h, await seedCollection(h, alice, n + 1, fields));
      const robots = query(doc, "meta")
        .filter((m) => attr(m, "name") === "robots")
        .map((m) => attr(m, "content"));
      expect([fields, status, robots]).toEqual([fields, 200, ["noindex, noarchive"]]);
    }
  });

  it("serves the FeaturedCollection to an ActivityPub client, and moves a browser from the document to the page", async () => {
    const { h, alice, bob, carol } = await world();
    const id = await seedCollection(h, alice, 1);
    await seedItem(h, id, 1, bob, 1);
    const document = `/ap/users/alice/collections/${id}`;
    const ap = { headers: { accept: "application/activity+json" } };
    const direct = await h.request(document, ap);
    const negotiated = await h.request(`/collections/${id}`, ap);
    expect([negotiated.status, negotiated.headers.get("content-type"), negotiated.headers.get("vary")]).toEqual([
      200,
      "application/activity+json",
      "Accept",
    ]);
    const body = await negotiated.text();
    expect(body).toBe(await direct.text());
    expect(JSON.parse(body)).toMatchObject({ type: "FeaturedCollection", id: `https://kopje.test${document}` });
    const html = await h.request(document, { headers: { accept: "text/html,application/xhtml+xml" } });
    expect([html.status, html.headers.get("location")]).toEqual([302, `/collections/${id}`]);
    const remote = await seedCollection(
      h,
      await seedAccount(h.store, { username: "erin", domain: "remote.example" }),
      2,
    );
    const hidden = await seedCollection(h, carol, 3);
    await suspend(h, carol);
    for (const path of [`/collections/${collectionId(99)}`, `/collections/${remote}`, `/collections/${hidden}`]) {
      const answer = await h.request(path, ap);
      expect([path, answer.status, await answer.text()]).toEqual([path, 404, "Not Found"]);
    }
    const unknown = await h.request(`/ap/users/alice/collections/${collectionId(99)}`, {
      headers: { accept: "text/html" },
    });
    expect(unknown.status).toBe(404);
  });

  // Each form as Mastodon 4.7.5's Rails (8.1.3.1, Ruby 4.0) makes of it at CollectionsController: 302 where it
  // redirects or renders the page, 200 for the document, 406 for neither.
  it("reads a collection document's Accept as Mastodon's Rails does", async () => {
    const { h, alice } = await world();
    const id = await seedCollection(h, alice, 1);
    const document = `/ap/users/alice/collections/${id}`;
    const XHR = { "x-requested-with": "XMLHttpRequest" };
    const forms: [Record<string, string>, number][] = [
      [{ accept: "application/json, text/html;q=0.1" }, 200],
      [{ accept: "text/html;q=0.1, application/json" }, 200],
      [{ accept: "text/html;q=0.5, application/json;q=0.5" }, 302],
      [{ accept: "application/json;q=0.5, text/html;q=0.5" }, 200],
      [{ accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' }, 200],
      [{}, 302],
      [{ accept: "application/activity+json, */*;q=0.1" }, 302],
      [{ accept: "*/*" }, 302],
      [{ accept: "*/*;q=0.5, application/json" }, 200],
      [{ accept: "application/*" }, 302],
      [{ accept: "image/png" }, 406],
      [{ accept: "foo, application/json" }, 406],
      [{ accept: "TEXT/HTML, application/json" }, 200],
      [{ accept: "text/xml, application/json, application/xhtml+xml" }, 302],
      [{ accept: "text/html;q=.3, application/json;q=0.2" }, 302],
      [{ accept: "text/html;q=1.e-1, application/json;q=0.2" }, 200],
      [{ accept: "application/json;q=0.285, text/html;q=0.29" }, 200],
      [{ accept: "application/json, */*;q=0.1", ...XHR }, 200],
      [{ accept: "application/json, */*;q=0.1", "x-requested-with": "xmlhttprequest, fetch" }, 200],
      [{ accept: "*/*", ...XHR }, 302],
      [XHR, 406],
      [{ ...XHR, "content-type": "Application/JSON; charset=utf-8" }, 200],
      [{ ...XHR, "content-type": "text/html" }, 302],
      [{ ...XHR, "content-type": "" }, 406],
      [{ "content-type": "application/json" }, 302],
      // Puma passes the header as bytes, so an NBSP (UTF-8 or a single byte) is not blank: InvalidType there.
      [{ accept: "\u00c2\u00a0" }, 406],
      [{ accept: "\u00a0" }, 406],
    ];
    for (const [headers, status] of forms) {
      const answer = await h.request(document, { headers });
      const location = status === 302 ? `/collections/${id}` : null;
      expect([headers, answer.status, answer.headers.get("location")]).toEqual([headers, status, location]);
    }
  });

  // Mastodon's route is `/ap/users/:account_id/collections/:id(.:format)`; Rails reads parameters[:format] before the
  // Accept.
  it("reads a collection document's format parameter as Mastodon's route does", async () => {
    const { h, alice } = await world();
    const id = await seedCollection(h, alice, 1);
    const missing = collectionId(99);
    const deep = (n: number) => `format=json&a${"[b]".repeat(n)}=1`;
    const fields = (n: number) => `format=json&${Array.from({ length: n }, (_, i) => `k${i}=1`).join("&")}`;
    const forms: [string, Record<string, string>, number, number][] = [
      [".json", {}, 200, 404],
      [".html", { accept: "application/json" }, 302, 404],
      [".xhtml", {}, 302, 404],
      [".xml", {}, 406, 404],
      [".JSON", {}, 406, 404],
      [".j%73on", {}, 200, 404],
      [".%2E", {}, 406, 404],
      [".", {}, 404, 404],
      [".%FF", {}, 400, 400],
      ["?format=json", { accept: "text/html" }, 200, 404],
      ["?format=html", { accept: "application/json" }, 302, 404],
      [".json?format=html", {}, 200, 404],
      ["?format", { accept: "application/json" }, 200, 404],
      ["?format=", { accept: "application/json" }, 406, 404],
      ["?format[]=json", { accept: "application/json" }, 406, 404],
      ["?format=json&format=html", { accept: "application/json" }, 302, 404],
      ["?%66ormat=json", {}, 200, 404],
      ["?format=json;format=html", { accept: "application/json" }, 406, 404],
      ["?format=json&a=2&a[b]=1", {}, 400, 400],
      ["?format=json&a=1&a[]=2", {}, 400, 400],
      ["?format=json&a=%FF", {}, 400, 400],
      ["?format=json&a=%ZZ", {}, 400, 400],
      ["?a[b]=1&a=2", { accept: "foo bar" }, 406, 406],
      ["?format=json&a[][b]=1&a[]&a[][b][c]=2", {}, 400, 400],
      [`?${deep(31)}`, {}, 200, 404],
      [`?${deep(32)}`, {}, 400, 400],
      [`?${fields(4095)}`, {}, 200, 404],
      [`?${fields(4096)}`, {}, 400, 400],
      ["", { accept: "foo bar" }, 406, 406],
    ];
    for (const [suffix, headers, found, gone] of forms) {
      const answers = [];
      for (const target of [id, missing]) {
        const answer = await h.request(`/ap/users/alice/collections/${target}${suffix}`, { headers });
        answers.push([answer.status, answer.headers.get("location")]);
      }
      const location = found === 302 ? `/collections/${id}` : null;
      expect([suffix.slice(0, 60), answers]).toEqual([
        suffix.slice(0, 60),
        [
          [found, location],
          [gone, null],
        ],
      ]);
    }
  });

  // Every Mastodon controller runs ParamsWrapper#_wrapper_enabled? first, which reads the Content-Type, a GET's
  // included: one Rails cannot read is 406.
  it("refuses a Content-Type Rails cannot read before the format and the collection, as Mastodon does", async () => {
    const { h, alice } = await world();
    const id = await seedCollection(h, alice, 1);
    const missing = collectionId(99);
    const broken = { accept: "application/json", "content-type": "broken" };
    const forms: [string, Record<string, string>, number, number][] = [
      [".json", broken, 406, 406],
      [".html", broken, 406, 406],
      ["?format=json", broken, 406, 406],
      ["", broken, 406, 406],
      ["", { accept: "application/json", "content-type": "" }, 406, 406],
      ["", { accept: "application/json", "content-type": " Text/HTML , x" }, 200, 404],
      ["?a=%ZZ", broken, 400, 400],
      ["?%FF=2&%FF[b]=1", broken, 400, 400],
      [".%FF", broken, 400, 400],
      ["?a=%FF", broken, 406, 406],
      ["?%FF=1", broken, 406, 406],
      ["?a=%FF", { accept: "application/json", "content-type": "application/json" }, 400, 400],
    ];
    for (const [suffix, headers, found, gone] of forms) {
      const answers = [];
      for (const target of [id, missing]) {
        answers.push((await h.request(`/ap/users/alice/collections/${target}${suffix}`, { headers })).status);
      }
      expect([suffix, headers["content-type"], answers]).toEqual([suffix, headers["content-type"], [found, gone]]);
    }
  });

  it("reads each page and the site facts in one Store call", async () => {
    const { h, calls } = await countedHarness(["alice", "bob"]);
    const served = await seedCollection(h, h.users.alice.id, 1);
    const suspended = await seedCollection(h, h.users.bob.id, 2);
    await suspend(h, h.users.bob.id);
    for (const [path, status] of [
      [`/collections/${served}`, 200],
      [`/collections/${collectionId(99)}`, 404],
      [`/collections/${suspended}`, 410],
    ] as const) {
      expect([path, await calls(path)]).toEqual([path, { status, calls: ["webCollectionPage"] }]);
    }
  });
});

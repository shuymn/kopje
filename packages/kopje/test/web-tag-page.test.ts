import { runInDurableObject } from "cloudflare:test";
import { jsx } from "hono/jsx";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { ANSWER_BYTES, jsonBytes } from "../src/domain/answer-budget";
import { pageCursor } from "../src/domain/web-pages/paging";
import type { Site } from "../src/domain/web-pages/site";
import { TAG_PAGE_SIZE, tagPageWithin } from "../src/domain/web-pages/tags";
import { TagPage } from "../src/web/pages/tag";
import { STRINGS } from "../src/web/strings";
import { bearer, settle, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { growConditionWorld, WALKED_TABLES } from "./condition-walk-helpers";
import { blockDomain } from "./domain-block-helpers";
import { expectFullPages, shownFeed, tagFrameBytes, viaRoute, walkFeed as walk } from "./profile-page-helpers";
import { type PlannedStatement, plannedSql, scansOf, staleStatistics } from "./read-helpers";
import { community, post, remoteAccount, seedStatus, type SeedStatus } from "./status-helpers";
import { attr, one, parseHtml, query, text } from "./web-dom";
import { render } from "./web-fixtures";

// The hashtag page: /tags/:name lists the hashtag's local public posts to an anonymous viewer (VIS-4), newest first,
// paged both ways by status id.

type Harness = Awaited<ReturnType<typeof community>>;

const SITE: Site = { domain: "kopje.test", documents: { privacyPolicy: false, termsOfService: false } };

// A walk of the read within `answerBytes`, rendered as the route renders it; each answer within its budget.
function within(h: Harness, answerBytes: number) {
  return async (path: string) => {
    const url = new URL(path, "https://kopje.test");
    const name = decodeURIComponent(url.pathname.replace(/^\/tags\//, ""));
    const cursor = pageCursor(url.searchParams.get("max_id"), url.searchParams.get("min_id"));
    const page = await runInDurableObject(h.store, (_instance, state) =>
      tagPageWithin(new Db(state.storage.sql), { name, cursor, now: NOW }, SITE, answerBytes),
    );
    if (page.status !== "ok") {
      throw new Error(page.status);
    }
    expect(jsonBytes({ ...page, site: SITE })).toBeLessThanOrEqual(answerBytes);
    return await render(jsx(TagPage, { ...page, cursor, site: SITE }));
  };
}

// Seeds statuses in time order, one second apart. A visible one is recorded with its card's link; a hidden one by its
// reason: by its visibility or its server (never a candidate, so no page names it) or by its author's availability (a
// candidate, whose id a pager may name, never a card).
function seeder(h: Harness) {
  let published = NOW - 86_400_000;
  const visible: { id: string; href: string }[] = [];
  const hidden: string[] = [];
  const unavailable: string[] = [];
  const add = async (
    status: Omit<SeedStatus, "published">,
    shows: { username: string } | "hidden" | "unavailable" | "other",
  ) => {
    published += 1000;
    const id = await seedStatus(h.store, { ...status, published });
    if (shows === "hidden") {
      hidden.push(id);
    } else if (shows === "unavailable") {
      unavailable.push(id);
    } else if (shows !== "other") {
      visible.push({ id, href: `/@${shows.username}/${id}` });
    }
    return id;
  };
  const expected = () => visible.toSorted((a, b) => (a.id < b.id ? 1 : -1)).map((seed) => seed.href);
  return { add, visible, hidden, unavailable, expected };
}

// Visible #cats posts among every kind the page leaves out. The 200 posts of a suspended account in a row are
// candidates the rule hides, longer than a candidate window (streamWindow(20) = 40), so consecutive pages pass empty.
async function world() {
  const h = await community(["alice", "bob", "dave"]);
  const { alice, bob, dave } = h.users;
  const carol = await remoteAccount(h.store, "carol", "carol.example");
  const erin = await remoteAccount(h.store, "erin", "blocked.example");
  await blockDomain(h.store, "blocked.example");
  await sql(
    h.store,
    "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
    new Date(NOW).toISOString(),
    dave.id,
  );
  const s = seeder(h);
  const privateParent = await s.add(
    { accountId: bob.id, visibility: "private", content: "<p>HIDDEN private parent</p>" },
    "hidden",
  );
  let previous: string | null = null;
  for (let i = 0; i < 70; i++) {
    const [author, username] = i % 3 === 0 ? [bob, "bob"] : [alice, "alice"];
    const reply =
      i % 8 === 1 && previous !== null ? { inReplyToId: previous } : i % 9 === 4 ? { inReplyToId: privateParent } : {};
    const id = await s.add(
      { accountId: author.id, visibility: "public", tags: ["cats"], content: `<p>shown ${i}</p>`, ...reply },
      { username },
    );
    if (i % 5 === 0) {
      for (const visibility of ["unlisted", "private", "direct", "limited"] as const) {
        await s.add(
          { accountId: alice.id, visibility, tags: ["cats"], content: `<p>HIDDEN ${visibility}</p>` },
          "hidden",
        );
      }
    }
    if (i % 6 === 2) {
      for (const remote of [carol, erin]) {
        await s.add(
          { accountId: remote, visibility: "public", tags: ["cats"], content: "<p>HIDDEN remote</p>" },
          "hidden",
        );
      }
    }
    if (i % 10 === 3) {
      await s.add({ accountId: bob.id, visibility: "public", tags: ["dogs"], content: "<p>HIDDEN dogs</p>" }, "other");
      await s.add({ accountId: bob.id, visibility: "public", reblogOfId: id, tags: ["cats"] }, "hidden");
    }
    if (i === 20) {
      for (let j = 0; j < 200; j++) {
        await s.add(
          { accountId: dave.id, visibility: "public", tags: ["cats"], content: `<p>HIDDEN suspended ${j}</p>` },
          "unavailable",
        );
      }
    }
    if (i === 30) {
      for (let j = 0; j < 130; j++) {
        await s.add(
          { accountId: alice.id, visibility: "private", tags: ["cats"], content: `<p>HIDDEN private ${j}</p>` },
          "hidden",
        );
      }
    }
    previous = id;
  }
  // The partners of the replies, as a writer records them.
  await sql(
    h.store,
    `UPDATE statuses SET in_reply_to_account_id = (SELECT p.account_id FROM statuses p WHERE p.id = statuses.in_reply_to_id)
		WHERE in_reply_to_id IS NOT NULL`,
  );
  return { h, ...s, privateParent };
}

describe("the hashtag page", () => {
  it("walks to both ends in the order seeded, and names nothing hidden", async () => {
    const w = await world();
    const expected = w.expected();
    expect(expected.length).toBeGreaterThan(3 * TAG_PAGE_SIZE);
    const walked = await walk(viaRoute(w.h), "/tags/cats");
    expect(walked.down).toEqual(expected);
    expect(walked.up).toEqual(expected);
    // The 200 posts of the suspended account pass more than one window with nothing shown, and each such page
    // still links on.
    expect(walked.sizes.join(" ")).toMatch(/\b0 0\b/);
    const replyTo = walked.pages.flatMap((html) => shownFeed(html).replyTo);
    // A reply's visible parent is linked; a hidden one is not.
    expect(replyTo.length).toBeGreaterThan(0);
    for (const html of walked.pages) {
      // The whole HTML (meta tags, pager URLs, alt text) names nothing hidden by visibility or server.
      for (const id of w.hidden) {
        expect(html.includes(id) ? id : null).toBeNull();
      }
      expect(html).not.toContain("HIDDEN");
      const cards = query(one(parseHtml(html), "main"), "article").map(
        (article) => JSON.stringify(article.attrs) + text(article),
      );
      for (const id of w.unavailable) {
        expect(cards.some((card) => card.includes(id)) ? id : null).toBeNull();
      }
    }
    // The guarded branches ran: the hidden posts are rows of the hashtag, public ones among them.
    const [rows] = (await sql<{ n: number }>(
      w.h.store,
      `SELECT count(*) AS n FROM status_tags WHERE name = 'cats' AND public = 1 AND status_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...w.hidden, ...w.unavailable]),
    )) as [{ n: number }];
    expect(rows.n).toBeGreaterThan(200);
  }, 300_000);

  // Every page is noindex, as Mastodon's (tags/show.html.haml).
  it("serves accepted spellings of a name, its normalized path canonical, and marks every page noindex", async () => {
    const h = await community(["alice"]);
    await seedStatus(h.store, { accountId: h.users.alice.id, visibility: "public", tags: ["cafe"] });
    await seedStatus(h.store, { accountId: h.users.alice.id, visibility: "public", tags: ["自宅サーバー"] });
    const head = async (path: string) => {
      const response = await h.request(path);
      expect([path, response.status]).toEqual([path, 200]);
      const doc = parseHtml(await response.text());
      const meta = (name: string) =>
        query(doc, "meta")
          .filter((m) => attr(m, "name") === name || attr(m, "property") === name)
          .map((m) => attr(m, "content"));
      return {
        h1: text(one(doc, "h1")),
        title: text(one(doc, "title")),
        ogTitle: meta("og:title"),
        cards: query(doc, "article").length,
        robots: meta("robots"),
        ogUrl: meta("og:url"),
        canonical: query(doc, "link")
          .filter((l) => attr(l, "rel") === "canonical")
          .map((l) => attr(l, "href")),
      };
    };
    const cafe = "https://kopje.test/tags/cafe";
    for (const path of ["/tags/cafe", "/tags/CAFE", `/tags/${encodeURIComponent("Café")}`]) {
      expect([path, await head(path)]).toEqual([
        path,
        {
          h1: "#cafe",
          title: "#cafe",
          ogTitle: ["#cafe"],
          cards: 1,
          robots: ["noindex"],
          ogUrl: [cafe],
          canonical: [cafe],
        },
      ]);
    }
    const jp = `https://kopje.test/tags/${encodeURIComponent("自宅サーバー")}`;
    expect(await head(`/tags/${encodeURIComponent("自宅サーバー")}`)).toEqual({
      h1: "#自宅サーバー",
      title: "#自宅サーバー",
      ogTitle: ["#自宅サーバー"],
      cards: 1,
      robots: ["noindex"],
      ogUrl: [jp],
      canonical: [jp],
    });
    for (const cursor of ["?max_id=900000000000000000", "?min_id=1"]) {
      expect([cursor, await head(`/tags/CAFE${cursor}`)]).toEqual([
        cursor,
        {
          h1: "#cafe",
          title: "#cafe",
          ogTitle: ["#cafe"],
          cards: 1,
          robots: ["noindex"],
          ogUrl: [cafe],
          canonical: [cafe],
        },
      ]);
    }
    // An invalid cursor serves the first page.
    expect((await head("/tags/cafe?max_id=x1")).robots).toEqual(["noindex"]);
    // A name at the bound of the hashtags Kopje lists (256 code points) is a page; past it, the same 404 as any
    // other miss (test/web-read-seam.test.ts).
    expect((await head(`/tags/${"a".repeat(256)}`)).h1).toBe(`#${"a".repeat(256)}`);
    expect((await h.request(`/tags/${"a".repeat(257)}`)).status).toBe(404);
  });

  // What the page shows of a hashtag whose posts are all hidden: none of them, as for a hashtag never used. With no
  // more hidden candidates than a window, the pages are the same bytes; past a window, its pager may still move on by
  // the id of a public post whose author is unavailable (a candidate, RES-7), and shows nothing else of it.
  it("shows nothing of a hashtag whose posts are all hidden", async () => {
    const h = await community(["alice", "dave"]);
    const carol = await remoteAccount(h.store, "carol", "carol.example");
    await sql(
      h.store,
      "UPDATE local_accounts SET suspended_at = ? WHERE account_id = ?",
      new Date(NOW).toISOString(),
      h.users.dave.id,
    );
    const seeded: string[] = [];
    for (const visibility of ["unlisted", "private", "direct", "limited"] as const) {
      seeded.push(await seedStatus(h.store, { accountId: h.users.alice.id, visibility, tags: ["secret"] }));
    }
    seeded.push(await seedStatus(h.store, { accountId: carol, visibility: "public", tags: ["secret"] }));
    seeded.push(await seedStatus(h.store, { accountId: h.users.dave.id, visibility: "public", tags: ["secret"] }));
    const [rows] = (await sql<{ n: number }>(
      h.store,
      "SELECT count(*) AS n FROM status_tags WHERE name = 'secret'",
    )) as [{ n: number }];
    expect(rows.n).toBe(seeded.length);
    const secret = await h.request("/tags/secret");
    const nothing = await h.request("/tags/nothing");
    expect([secret.status, nothing.status]).toEqual([200, 200]);
    const html = await secret.text();
    expect(html.replaceAll("secret", "nothing")).toBe(await nothing.text());
    expect(query(one(parseHtml(html), "main"), "p", "muted").map(text)).toEqual([STRINGS.tag.noPosts]);
    // 41 public posts of the suspended account fill a window (streamWindow(20) = 40) and pass it: every page shows
    // no post, no text and no name of theirs, and the walk ends.
    for (let i = 0; i < 41; i++) {
      await seedStatus(h.store, {
        accountId: h.users.dave.id,
        visibility: "public",
        tags: ["secret"],
        content: `<p>HIDDEN suspended ${i}</p>`,
        published: NOW - 1_000_000 + i * 1000,
      });
    }
    const walked = await walk(viaRoute(h), "/tags/secret");
    expect(walked.down).toEqual([]);
    expect(walked.up).toEqual([]);
    expect(walked.pages.length).toBeGreaterThan(1);
    for (const page of walked.pages) {
      expect(page).not.toContain("HIDDEN");
      expect(page).not.toContain("@dave");
      expect(query(one(parseHtml(page), "main"), "article")).toEqual([]);
    }
  });

  it("reads the key posting stores for a name whose single pass is no fixed point", async () => {
    // U+1100 U+0301 U+1161: one pass leaves U+1100 U+1161, the second U+AC00, the key posting stores (#1257). The page
    // of either spelling reads that key, and names it as canonical.
    const h = await community(["alice"]);
    const name = "\u1100\u0301\u1161";
    const key = "\uAC00";
    const status = await post(h, h.users.alice, { status: `#${name} hi` });
    expect(await sql(h.store, "SELECT name FROM status_tags WHERE status_id = ?", status.id)).toEqual([{ name: key }]);
    const response = await h.request(`/tags/${encodeURIComponent(name)}`);
    expect(response.status).toBe(200);
    const doc = parseHtml(await response.text());
    expect(query(doc, "article")).toHaveLength(1);
    expect(
      query(doc, "link")
        .filter((l) => attr(l, "rel") === "canonical")
        .map((l) => attr(l, "href")),
    ).toEqual([`https://kopje.test/tags/${encodeURIComponent(key)}`]);
  });
});

// A post of `chars` characters of content.
const sized = (chars: number, label: string) => `<p>${label} ${"x".repeat(chars)}</p>`;

describe("the hashtag page at its ends", () => {
  it("offers a side only when a post lies there, at both ends of exact pages", async () => {
    const h = await community(["alice"]);
    for (let i = 0; i < 2 * TAG_PAGE_SIZE; i++) {
      const published = NOW - (2 * TAG_PAGE_SIZE - i) * 1000;
      await seedStatus(h.store, { accountId: h.users.alice.id, visibility: "public", tags: ["cats"], published });
    }
    expectFullPages(await walk(viaRoute(h), "/tags/cats"), TAG_PAGE_SIZE, 2);
  });
});

describe("the hashtag page within a page budget", () => {
  // A budget that holds about 25 kB beside the frame: small posts (about 2 kB of JSON) fill a page before 20, so pages
  // are cut by bytes, underfilled; large ones (about 30 kB) are stubbed when they come first and end a page when they
  // come later.
  it("walks to both ends through byte cuts and stubs", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const s = seeder(h);
    let previous: string | null = null;
    for (let i = 0; i < 60; i++) {
      const large = i % 7 === 3;
      const reply = i % 6 === 1 && previous !== null ? { inReplyToId: previous } : {};
      previous = await s.add(
        {
          accountId: alice.id,
          visibility: "public",
          tags: ["cats"],
          content: sized(large ? 30_000 : 1_000, `alice ${i}`),
          ...reply,
        },
        { username: "alice" },
      );
    }
    const walked = await walk(within(h, tagFrameBytes("cats", SITE) + 25_000), "/tags/cats");
    expect(walked.down).toEqual(s.expected());
    expect(walked.up).toEqual(s.expected());
    // Cut by bytes: pages that link on with fewer than 20.
    expect(walked.sizes.slice(0, -1).some((size) => size > 0 && size < TAG_PAGE_SIZE)).toBe(true);
    // Stubbed first posts: rows without an author block.
    const stubs = walked.pages.flatMap((html) =>
      query(one(parseHtml(html), "main"), "article").filter((article) => query(article, "div", "who").length === 0),
    );
    expect(stubs.length).toBeGreaterThan(0);
  }, 300_000);
});

describe('the hashtag page’s reads (RES-7, docs/visibility.md "Read bounds")', () => {
  // The page's statements on status_tags and statuses, and those over the candidates by key (the conditions' and the
  // rule's), with statistics taken before the Store grew: the hashtag's stream seeks status_tags_public from the
  // cursor, no statement scans statuses, accounts, status_tags or media_attachments, and a page below a fixed cursor
  // reads the same rows with 20 or 2,000 newer posts (local and remote, public and private, all with the hashtag)
  // above it, and the growth of growConditionWorld (remote posts the local timeline rejects, unrelated accounts, media
  // and other hashtags).
  it("seeks from the cursor through the public hashtags’ index, with stale statistics", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const carol = await remoteAccount(h.store, "carol", "carol.example");
    let published = NOW - 86_400_000;
    const add = (status: Omit<SeedStatus, "published" | "tags">) => {
      published += 1000;
      return seedStatus(h.store, { ...status, tags: ["cats"], published });
    };
    const below: string[] = [];
    for (let i = 0; i < 2 * TAG_PAGE_SIZE; i++) {
      below.push(await add({ accountId: alice.id, visibility: "public" }));
    }
    const cursor = { maxId: below.at(-1)! };
    const newer = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await add({ accountId: i % 3 === 2 ? carol : alice.id, visibility: i % 2 === 0 ? "public" : "private" });
      }
    };
    await newer(20);
    const capture = async () => {
      const run = await runInDurableObject(h.store, (_instance, state) => {
        const plans: PlannedStatement[] = [];
        const page = tagPageWithin(
          new Db(
            plannedSql(
              state.storage.sql,
              /status_tags|FROM (?:main\.)?statuses s\b|FROM json_each\(\?\d\) c\s+CROSS JOIN (?:main\.)?statuses s\b/,
              plans,
            ),
          ),
          { name: "cats", cursor, now: NOW },
          SITE,
          ANSWER_BYTES,
        );
        return { plans, page };
      });
      if (run.page.status !== "ok") {
        throw new Error(run.page.status);
      }
      expect(run.page.statuses.map((status) => status.id)).toEqual(below.slice(0, -1).toReversed().slice(0, 20));
      for (const statement of run.plans) {
        expect(scansOf(statement.plan, WALKED_TABLES)).toEqual([]);
      }
      expect(
        run.plans.some((statement) =>
          statement.plan.some((d) => /USING (?:COVERING )?INDEX status_tags_public/.test(d)),
        ),
      ).toBe(true);
      return run.plans.reduce((sum, statement) => sum + statement.rows, 0);
    };
    const { before, after } = await staleStatistics(h, {
      capture,
      grow: async () => {
        await newer(2000);
        await growConditionWorld(h.store, alice.id, "cats");
      },
    });
    expect(after).toBe(before);
  }, 120_000);
});

// The page a /tags/:name segment names (tag-page-name.ts tagPageName): served by its normalized name, a hashtag name or
// the key of a public post's hashtag, and naming that name as canonical, which answers in turn (#1888).
describe("the hashtag page's name", () => {
  const enc = encodeURIComponent;
  // What `path` answers: its status, heading, the posts' links and the canonical path.
  const opened = async (h: Harness, path: string) => {
    const response = await h.request(path);
    const html = await response.text();
    if (response.status !== 200) {
      return { status: response.status, h1: null, items: [], canonical: null };
    }
    const doc = parseHtml(html);
    const canonical = query(doc, "link").filter((l) => attr(l, "rel") === "canonical");
    return {
      status: response.status,
      h1: text(one(doc, "h1")),
      items: shownFeed(doc).items,
      canonical: canonical.length === 1 ? new URL(attr(canonical[0]!, "href")!).pathname : null,
    };
  };
  const keysOf = (h: Harness, id: string) =>
    sql(h.store, "SELECT name, public FROM status_tags WHERE status_id = ?", id);

  // C1, C3b. A spelling whose normalized name is a hashtag name, a name a public post carries, and `<name>.html`.
  it("names a canonical page that answers with the same heading and posts", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    for (const [status, key] of [
      ["#_́_ one", "__"],
      ["#café two", "cafe"],
      ["#ab three", "ab"],
      ["#cats four", "cats"],
      ["#ᄀ́ᅡ five", "가"],
    ] as const) {
      const posted = await post(h, alice, { status });
      expect(await keysOf(h, posted.id)).toEqual([{ name: key, public: 1 }]);
    }
    for (const [path, key] of [
      [`/tags/${enc("_́_")}`, "__"],
      [`/tags/${enc("Café")}`, "cafe"],
      [`/tags/${enc("ＣＡＦＥ")}`, "cafe"],
      ["/tags/a-b", "ab"],
      ["/tags/%23cats", "cats"],
      [`/tags/${enc("ᄀ́ᅡ")}`, "가"],
      ["/tags/cats.html", "cats"],
      ["/tags/CAFE.html", "cafe"],
      [`/tags/${enc("_́_")}.html`, "__"],
    ] as const) {
      const page = await opened(h, path);
      expect([path, page.status, page.h1, page.canonical]).toEqual([path, 200, `#${key}`, `/tags/${enc(key)}`]);
      expect(page.items, path).toHaveLength(1);
      expect([path, await opened(h, page.canonical!)]).toEqual([path, page]);
    }
  });

  // C2. Step 5: a normalized name that is no hashtag name, served only while a public post carries it.
  it("serves a name that is no hashtag name only while a public post carries it", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const both = async () => [(await opened(h, "/tags/__")).status, (await opened(h, `/tags/${enc("_́_")}`)).status];
    expect(await both()).toEqual([404, 404]);
    const hidden = await post(h, alice, { status: "#_́_ private", visibility: "private" });
    const unlisted = await post(h, alice, { status: "#_́_ unlisted", visibility: "unlisted" });
    // The guarded rows exist: the hashtag is stored, but on no public post.
    expect([await keysOf(h, hidden.id), await keysOf(h, unlisted.id)]).toEqual([
      [{ name: "__", public: 0 }],
      [{ name: "__", public: 0 }],
    ]);
    expect(await both()).toEqual([404, 404]);
    const shown = await post(h, alice, { status: "#_́_ public" });
    expect(await both()).toEqual([200, 200]);
    const deleted = await h.request(`/api/v1/statuses/${shown.id}`, bearer(alice.token, { method: "DELETE" }));
    expect(deleted.status).toBe(200);
    await settle(h.store);
    expect(await keysOf(h, shown.id)).toEqual([]);
    expect(await both()).toEqual([404, 404]);
    // Other names that are no hashtag name: 404 with no public post, 200 while a public post, even a remote one,
    // carries the key.
    const carol = await remoteAccount(h.store, "carol", "carol.example");
    for (const [path, key] of [
      ["/tags/123", "123"],
      ["/tags/_", "_"],
      ["/tags/%E2%80%8C", "‌"],
    ] as const) {
      expect([path, (await opened(h, path)).status]).toEqual([path, 404]);
      await seedStatus(h.store, { accountId: carol, visibility: "public", tags: [key] });
      expect([path, (await opened(h, path)).status]).toEqual([path, 200]);
    }
  });

  // C3. Mastodon's route reads a `.` as the start of the format: only `.html` after a dotless name serves.
  it("answers 404 for a segment with a dot other than one trailing .html", async () => {
    const h = await community(["alice"]);
    await post(h, h.users.alice, { status: "#cats #ab" });
    expect((await opened(h, "/tags/cats")).status).toBe(200);
    for (const path of [
      "/tags/cats.rss",
      "/tags/cats.json",
      "/tags/a.b",
      "/tags/.html",
      "/tags/a.b.html",
      "/tags/cats.HTML",
    ]) {
      expect([path, (await opened(h, path)).status]).toEqual([path, 404]);
    }
  });

  // C4. The segment bound the tagged route shares (taggedSegmentServes), in UTF-16 code units of the segment as
  // requested, before a stripped .html.
  it("answers 404 for a segment past 1,000 UTF-16 code units, and serves one at it", async () => {
    const h = await community(["alice"]);
    await post(h, h.users.alice, { status: "#a" });
    const bold = "\u{1D400}";
    expect(bold.length).toBe(2);
    for (const [segment, status] of [
      [`a${"-".repeat(999)}`, 200],
      [`${bold}${"-".repeat(998)}`, 200],
      [`a${"-".repeat(999)}.html`, 200],
      [`a${"-".repeat(1000)}`, 404],
      [`${bold}${"-".repeat(999)}`, 404],
      [`a${"-".repeat(1000)}.html`, 404],
    ] as const) {
      const page = await opened(h, `/tags/${enc(segment)}`);
      expect([segment.length, page.status, page.canonical]).toEqual([
        segment.length,
        status,
        status === 200 ? "/tags/a" : null,
      ]);
    }
  });

  // C5. A normalized name past the bound every hashtag Kopje lists is read by; normalizing the longest segment the
  // page takes stays quick (RES-2).
  it("answers 404 for a name that normalizes past the bound, quickly", async () => {
    const h = await community(["alice"]);
    expect((await opened(h, `/tags/${"a".repeat(256)}`)).status).toBe(200);
    expect((await opened(h, `/tags/${"a".repeat(257)}`)).status).toBe(404);
    const started = performance.now();
    expect((await opened(h, `/tags/${enc("ﷺ".repeat(1000))}`)).status).toBe(404);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

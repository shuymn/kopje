import { jsx } from "hono/jsx";
import { describe, expect, it } from "vitest";

import { itemBytes, jsonBytes } from "../src/domain/answer-budget";
import { MAX_STATUS_MEDIA, MAX_TAG_LENGTH, TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { MAX_HASHTAG_NAME_LENGTH } from "../src/domain/status-text";
import { MAX_STATUS_EDITS, type StatusEdit } from "../src/domain/statuses";
import { altCopyBytes, WEB_PAGE_BYTES } from "../src/domain/web-pages/budget";
import { PROFILE_PAGE_SIZE } from "../src/domain/web-pages/profile";
import { REPLIES_PAGE_SIZE, WEB_HISTORY_BYTES } from "../src/domain/web-pages/status";
import { TAG_PAGE_SIZE } from "../src/domain/web-pages/tags";
import {
  ACCOUNT_EMOJIS_BYTES,
  BIO_JSON_BYTES,
  COLLECTION_DESCRIPTION_LENGTH,
  COLLECTION_MAX_ITEMS,
  COLLECTION_NAME_LENGTH,
  CONTENT_JSON_BYTES,
  DISPLAY_NAME_LIMIT,
  EMOJI_ENTRY_BYTES,
  EMOJI_URL_LIMIT,
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
  MAX_FIELDS,
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MAX_REMOTE_OPTION_LENGTH,
  MAX_EMOJIS,
  MAX_REMOTE_OPTIONS,
  MEDIA_URL_LIMIT,
  SPOILER_JSON_BYTES,
  STATUS_EMOJIS_BYTES,
} from "../src/platform/stored-bounds";
import { SPOILER_BYTES, STATUS_CONTENT_BYTES } from "../src/security/html";
import { InteractionResultPage } from "../src/web/pages/interaction";
import { EMOJI_FIELD_IMAGES, EMOJI_PAGE_BYTES, EMOJI_PAGE_IMAGES, emojiHtml } from "../src/web/view/emoji";
import { seedAccount, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { acceptQuote } from "./budget-helpers";
import { BUILD } from "./helpers";
import { community, remoteAccount } from "./status-helpers";
import { attr, parseHtml, query, text as textOf } from "./web-dom";
import { render, SITE } from "./web-fixtures";
import { olderOf } from "./web-helpers";

// Three fills: `emoji` reaches each field's and the page's image counts; `emoji-escaped` uses emoji URLs of
// EMOJI_URL_LIMIT ampersands to reach the allowance's bytes; `escape` makes every text ampersands, which HTML escapes
// the most against JSON (five bytes for one). The parts no page renders are left empty, so the JSON holds nothing the
// HTML does not show.

type Fill = "emoji" | "emoji-escaped" | "escape";

const KIB = 1024;

let sequence = 800_000_000_000_000_000n;
const nextId = () => String(sequence++);

function text(fill: Fill, length: number): string {
  return fill === "escape" ? "&".repeat(length) : ":a:".repeat(Math.floor(length / 3));
}

// Normalization keeps ampersands, and HTML escapes them to five bytes each.
const ampersands = (prefix: string, bytes: number) => `${prefix}?`.padEnd(bytes, "&");

const emojiUrl = (fill: Fill) =>
  fill === "emoji" ? "https://emoji.example/0.png" : ampersands("https://emoji.example/0", EMOJI_URL_LIMIT);

// Presented bytes 1 + Σ(EMOJI_ENTRY_BYTES + n + 2·url), at most MAX_EMOJIS.
function snapshot(fill: Fill, bytes: number): string {
  const url = emojiUrl(fill);
  const pairs: [string, string][] = [];
  let size = 1;
  for (let i = 0; pairs.length < MAX_EMOJIS; i++) {
    const name =
      i < 26
        ? String.fromCharCode(97 + i)
        : `${String.fromCharCode(97 + Math.floor(i / 26) - 1)}${String.fromCharCode(97 + (i % 26))}`;
    size += EMOJI_ENTRY_BYTES + name.length + 2 * url.length;
    if (size > bytes) {
      break;
    }
    pairs.push([name, url]);
  }
  return JSON.stringify(pairs);
}

type Harness = Awaited<ReturnType<typeof community>>;

async function maximalAccount(h: Harness, id: string, fill: Fill, local: boolean): Promise<void> {
  await sql(
    h.store,
    "UPDATE accounts SET display_name = ?, note = ?, emojis = ? WHERE id = ?",
    text(fill, DISPLAY_NAME_LIMIT),
    `<p>${fill === "emoji" ? text(fill, BIO_JSON_BYTES - 9) : "&amp;".repeat((BIO_JSON_BYTES - 9) / 5)}</p>`,
    snapshot(fill, ACCOUNT_EMOJIS_BYTES),
    id,
  );
  if (local) {
    await sql(
      h.store,
      "UPDATE local_accounts SET fields = ? WHERE account_id = ?",
      JSON.stringify(
        Array.from({ length: MAX_FIELDS }, () => ({
          name: text(fill, MAX_FIELD_NAME),
          value: text(fill, MAX_FIELD_VALUE),
        })),
      ),
      id,
    );
  }
}

async function maximalStatus(h: Harness, author: string, fill: Fill, remote: boolean): Promise<string> {
  const id = nextId();
  await sql(
    h.store,
    `INSERT INTO statuses (id, uri, url, account_id, visibility, spoiler_text, content, published_at, emojis)
		VALUES (?, ?, ?, ?, 'public', ?, ?, ?, ?)`,
    id,
    remote ? `https://remote.example/objects/${id}` : `https://kopje.test/ap/o/${id}`,
    remote ? `https://remote.example/@bob/${id}` : null,
    author,
    text(fill, SPOILER_BYTES - 2),
    `<p>${fill === "emoji" ? text(fill, STATUS_CONTENT_BYTES - 9) : "&amp;".repeat((STATUS_CONTENT_BYTES - 9) / 5)}</p>`,
    new Date(NOW - 60_000).toISOString(),
    snapshot(fill, STATUS_EMOJIS_BYTES),
  );
  const types = ["video", "gifv", "image", "audio"];
  for (let i = 0; i < MAX_STATUS_MEDIA; i++) {
    await sql(
      h.store,
      `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, preview_url, description, meta)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      nextId(),
      author,
      id,
      i,
      types[i % types.length]!,
      ampersands(`https://media.example/${id}/${i}/full`, MEDIA_URL_LIMIT),
      ampersands(`https://media.example/${id}/${i}/small`, MEDIA_URL_LIMIT),
      "&".repeat(MAX_MEDIA_DESCRIPTION_LENGTH),
      JSON.stringify({ small: { width: 640, height: 360 } }),
    );
  }
  await sql(
    h.store,
    `INSERT INTO polls (status_id, options, tallies, votes_count, voters_count, expires_at)
		VALUES (?, ?, ?, 999999999, 999999999, ?)`,
    id,
    JSON.stringify(Array.from({ length: MAX_REMOTE_OPTIONS }, () => text(fill, MAX_REMOTE_OPTION_LENGTH))),
    JSON.stringify(Array.from({ length: MAX_REMOTE_OPTIONS }, () => 9_999_999)),
    new Date(NOW + 86_400_000).toISOString(),
  );
  await sql(h.store, "INSERT INTO status_tags (status_id, name, public) VALUES (?, 'walks', 1)", id);
  return id;
}

const REPLIES = { kind: "replies", cursor: null } as const;

// Each post with its quote takes about 0.8 MB of WEB_PAGE_BYTES, so the byte budget, not the page size, stops
// admission.
const CAPPED_POSTS = 4;

async function fixture(fill: Fill) {
  const h = await community(["alice"]);
  const { alice } = h.users;
  const bob = await remoteAccount(h.store, "bob");
  await maximalAccount(h, alice.id, fill, true);
  await maximalAccount(h, bob, fill, false);
  const posts: string[] = [];
  for (let i = 0; i < CAPPED_POSTS; i++) {
    const quoted = await maximalStatus(h, bob, fill, true);
    const post = await maximalStatus(h, alice.id, fill, false);
    await acceptQuote(h, post, quoted);
    posts.push(post);
  }
  return { h, posts };
}

// The most markup for the fewest JSON bytes.
async function compactStatus(h: Harness, author: string, remote: boolean): Promise<string> {
  const id = nextId();
  await sql(
    h.store,
    `INSERT INTO statuses (id, uri, url, account_id, visibility, spoiler_text, content, published_at, emojis)
		VALUES (?, ?, ?, ?, 'public', '', '<p>:a:</p>', ?, ?)`,
    id,
    remote ? `https://remote.example/objects/${id}` : `https://kopje.test/ap/o/${id}`,
    remote ? `https://remote.example/@bob/${id}` : null,
    author,
    new Date(NOW - 60_000).toISOString(),
    JSON.stringify([["a", "https://e.example/a.png"]]),
  );
  const types = ["video", "gifv", "audio", "video"];
  for (let i = 0; i < MAX_STATUS_MEDIA; i++) {
    await sql(
      h.store,
      `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, preview_url, description)
			VALUES (?, ?, ?, ?, ?, ?, ?, '')`,
      nextId(),
      author,
      id,
      i,
      types[i]!,
      `https://m.example/${i}`,
      `https://m.example/p${i}`,
    );
  }
  await sql(
    h.store,
    `INSERT INTO polls (status_id, options, tallies, votes_count, voters_count, expires_at)
		VALUES (?, ?, ?, 999999999, 999999999, ?)`,
    id,
    JSON.stringify(Array.from({ length: MAX_REMOTE_OPTIONS }, (_, i) => String.fromCodePoint(0x4e00 + i))),
    JSON.stringify(Array.from({ length: MAX_REMOTE_OPTIONS }, (_, i) => i)),
    new Date(NOW + 86_400_000).toISOString(),
  );
  await sql(h.store, "INSERT INTO status_tags (status_id, name, public) VALUES (?, 'walks', 1)", id);
  return id;
}

async function compactWorld() {
  const h = await community(["alice"]);
  const { alice } = h.users;
  const bob = await remoteAccount(h.store, "bob");
  await sql(
    h.store,
    "UPDATE accounts SET display_name = ?, emojis = ? WHERE id IN (?, ?)",
    ":a:",
    JSON.stringify([["a", "https://e.example/a.png"]]),
    alice.id,
    bob,
  );
  const compactPost = async (author: string, remote: boolean) => {
    const id = await compactStatus(h, author, remote);
    await acceptQuote(h, id, await compactStatus(h, bob, true));
    return id;
  };
  return { h, alice, bob, compactPost };
}

// A guard on the Worker's memory and the response's size; the weight targets for ordinary pages are
// test/web-sizes.test.ts's.
const htmlCeiling = (json: number) => 5 * json + 332_800 + 512 * KIB;

type Measured = {
  path: string;
  json: number;
  html: number;
  images: number;
  perField: number;
  quotes: number;
  bars: number;
};

async function measure(h: Harness, path: string, json: unknown): Promise<Measured> {
  return (await measured(h, path, json)).figures;
}

async function measured(h: Harness, path: string, json: unknown) {
  const response = await h.request(path);
  expect(response.status, path).toBe(200);
  const html = await response.text();
  const doc = parseHtml(html);
  const emoji = query(doc, "img").filter((img) => attr(img, "class") === "emoji");
  // The emoji of each field's element (names, warnings, bodies, choices).
  const fields = [
    ...query(doc, "div", "body"),
    ...query(doc, "span", "spoiler"),
    ...query(doc, "ul", "opts").flatMap((list) => query(list, "li")),
    ...query(doc, "dt"),
    ...query(doc, "dd"),
    ...query(doc, "h1"),
    ...query(doc, "a", "name"),
  ];
  const perField = Math.max(
    0,
    ...fields.map((f) => query(f, "img").filter((img) => attr(img, "class") === "emoji").length),
  );
  const figures: Measured = {
    path,
    json: jsonBytes(json),
    html: new TextEncoder().encode(html).length,
    images: emoji.length,
    perField,
    quotes: query(doc, "div", "quote").length,
    bars: query(doc, "svg", "fill").length,
  };
  return { figures, html, doc };
}

describe("the pages at the maxima", () => {
  for (const fill of ["emoji", "emoji-escaped", "escape"] as const) {
    it(`bound the HTML by its read and the emoji allowance, ${fill} fill`, async () => {
      const { h, posts } = await fixture(fill);
      const focal = posts.at(-1)!;
      const statusRead = await h.store.webStatusPage(BUILD, {
        handle: "alice",
        id: focal,
        now: NOW,
        tab: { kind: "replies", cursor: null },
      });
      const embedRead = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: null });
      expect([statusRead.status, embedRead.status]).toEqual(["ok", "ok"]);
      const profileRead = await h.store.webProfilePage(BUILD, {
        handle: "alice",
        tab: { kind: "posts" },
        cursor: null,
        now: NOW,
      });
      const tagRead = await h.store.webTagPage(BUILD, { name: "walks", cursor: null, now: NOW });
      // U+200B, which the read's normalization drops, pads the segment; double quotes are what the heading escapes the
      // most.
      const longTag = "walks".padEnd(MAX_HASHTAG_NAME_LENGTH, "\u200b");
      const quoteTag = '"'.repeat(MAX_HASHTAG_NAME_LENGTH);
      const taggedRead = (tag: string, maxId: string | null = null) =>
        h.store.webProfilePage(BUILD, {
          handle: "alice",
          tab: { kind: "tagged", tag },
          cursor: maxId === null ? null : { maxId },
          now: NOW,
        });
      const longRead = await taggedRead(longTag);
      const quoteRead = await taggedRead(quoteTag);
      if (
        profileRead.status !== "ok" ||
        tagRead.status !== "ok" ||
        statusRead.status !== "ok" ||
        longRead.status !== "ok" ||
        quoteRead.status !== "ok"
      ) {
        throw new Error("a page read failed");
      }
      // The padded segment's next page links both ways.
      const middleMaxId = olderOf(longRead) ?? "";
      const middleRead = await taggedRead(longTag, middleMaxId);
      if (middleRead.status !== "ok") {
        throw new Error("a page read failed");
      }
      expect(statusRead.value.quote).toMatchObject({ state: "accepted" });
      expect(statusRead.value.poll?.options).toHaveLength(MAX_REMOTE_OPTIONS);
      expect(statusRead.value.media_attachments).toHaveLength(MAX_STATUS_MEDIA);
      // Each feed's byte budget (WEB_PAGE_BYTES) stopped it short of its page size.
      for (const [read, size] of [
        [profileRead, PROFILE_PAGE_SIZE],
        [tagRead, TAG_PAGE_SIZE],
        [longRead, PROFILE_PAGE_SIZE],
        [middleRead, PROFILE_PAGE_SIZE],
      ] as const) {
        const shown = read.statuses.length + (read.stub === null ? 0 : 1);
        expect(shown).toBeGreaterThan(0);
        expect(shown).toBeLessThan(Math.min(size, CAPPED_POSTS));
        expect(read.paging.more).toBe(true);
        expect(jsonBytes(read)).toBeLessThanOrEqual(WEB_PAGE_BYTES);
      }
      const pages = [
        await measure(h, `/@alice/${focal}`, statusRead),
        await measure(h, "/@alice", profileRead),
        await measure(h, "/tags/walks", tagRead),
        await measure(h, `/@alice/${focal}/embed`, embedRead),
        await measure(h, `/@alice/tagged/${encodeURIComponent(longTag)}`, longRead),
      ];
      const longPath = `/@alice/tagged/${encodeURIComponent(longTag)}`;
      const middle = await measured(h, `${longPath}?max_id=${middleMaxId}`, middleRead);
      pages.push(middle.figures);
      expect(
        query(middle.doc, "a")
          .map((a) => attr(a, "href") ?? "")
          .filter((href) => /^\/@alice\/tagged\/[^?]+\?(max_id|min_id)=/.test(href))
          .map((href) => [href.split("?")[0] === longPath, href.split("?")[1]?.split("=")[0]]),
      ).toEqual(
        expect.arrayContaining([
          [true, "min_id"],
          [true, "max_id"],
        ]),
      );
      console.info(`Pages at the maxima, ${fill} fill: ${JSON.stringify(pages)}`);
      // The quoted segment's page lists nothing, so it reaches no emoji allowance.
      const quotedPage = await measured(h, `/@alice/tagged/${encodeURIComponent(quoteTag)}`, quoteRead);
      const quoted = quotedPage.figures;
      expect(quotedPage.html).toContain(`<h2>#${"&quot;".repeat(MAX_HASHTAG_NAME_LENGTH)}</h2>`);
      expect(quoteRead.statuses).toEqual([]);
      expect(quoted.json).toBeLessThanOrEqual(WEB_PAGE_BYTES);
      expect(quoted.html).toBeLessThanOrEqual(htmlCeiling(quoted.json));
      for (const page of pages) {
        expect(page.images, page.path).toBeLessThanOrEqual(512);
        expect(page.perField, page.path).toBeLessThanOrEqual(64);
        if (fill !== "escape") {
          const each = emojiHtml({ shortcode: "a", url: emojiUrl(fill) }).length;
          expect(page.images, page.path).toBe(Math.min(EMOJI_PAGE_IMAGES, Math.floor(EMOJI_PAGE_BYTES / each)));
          expect(page.perField, page.path).toBe(EMOJI_FIELD_IMAGES);
          // A measurement, not a ceiling.
          expect(page.html, page.path).toBeLessThanOrEqual(1.5 * page.json + 512 * KIB);
        } else {
          expect(page.images, page.path).toBe(0);
        }
        expect(page.html, page.path).toBeLessThanOrEqual(htmlCeiling(page.json));
        // So each page is within the HTML ceiling at WEB_PAGE_BYTES, about 5.8 MiB.
        expect(page.json, page.path).toBeLessThanOrEqual(WEB_PAGE_BYTES);
        expect(page.html, page.path).toBeLessThanOrEqual(htmlCeiling(WEB_PAGE_BYTES));
      }
    }, 600_000);
  }

  // The allowance is spent in document order; the follow dialog's title sits between the card and the posts.
  it("charge the follow dialog’s title before the posts, emoji fill", async () => {
    const { h } = await fixture("emoji");
    const { alice } = h.users;
    await sql(h.store, "UPDATE accounts SET display_name = ':a:', note = '' WHERE id = ?", alice.id);
    await sql(h.store, "UPDATE local_accounts SET fields = '[]' WHERE account_id = ?", alice.id);
    const read = await h.store.webProfilePage(BUILD, {
      handle: "alice",
      tab: { kind: "posts" },
      cursor: null,
      now: NOW,
    });
    const { figures, doc } = await measured(h, "/@alice", read);
    const emojiIn = (element: Parameters<typeof query>[0]) =>
      query(element, "img").filter((img) => attr(img, "class") === "emoji").length;
    const each = emojiHtml({ shortcode: "a", url: emojiUrl("emoji") }).length;
    expect(figures.images).toBe(Math.min(EMOJI_PAGE_IMAGES, Math.floor(EMOJI_PAGE_BYTES / each)));
    const title = query(doc, "h2").find((h2) => attr(h2, "id") === "follow-title")!;
    expect([emojiIn(query(doc, "h1")[0]!), emojiIn(title)]).toEqual([1, 1]);
  }, 600_000);

  // Nothing the page shows twice (the author's name) goes past the allowance.
  it("bound the look-up result by the emoji allowance, emoji fill", async () => {
    const { h, posts } = await fixture("emoji");
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: posts.at(-1)!, now: NOW, tab: null });
    if (read.status !== "ok") {
      throw new Error("a page read failed");
    }
    const each = emojiHtml({ shortcode: "a", url: emojiUrl("emoji") }).length;
    const allowance = Math.min(EMOJI_PAGE_IMAGES, Math.floor(EMOJI_PAGE_BYTES / each));
    for (const target of [
      { kind: "status", status: read.value },
      { kind: "account", account: read.value.account },
    ] as const) {
      const html = await render(
        jsx(InteractionResultPage, { site: SITE, target, uri: read.value.uri, csrf: "c".repeat(43) }),
      );
      const doc = parseHtml(html);
      const images = query(doc, "img").filter((img) => attr(img, "class") === "emoji");
      const button = query(doc, "button").find((b) => attr(b, "type") === "submit")!;
      expect([target.kind, images.length], target.kind).toEqual([target.kind, allowance]);
      expect(textOf(button), target.kind).toBe("Follow");
    }
  }, 600_000);

  // The head (about 0.8 MB) leaves no room for a capped quote, which is its stub, and room for some of the 12 accounts.
  for (const fill of ["emoji", "escape"] as const) {
    it(`bound the interaction tabs by the HTML ceiling and their budget, ${fill} fill`, async () => {
      const { h, posts } = await fixture(fill);
      const focal = posts.at(-1)!;
      await sql(
        h.store,
        `UPDATE quotes SET quoted_status_id = ?1, quoted_uri = (SELECT uri FROM statuses WHERE id = ?1),
					quoted_account_id = (SELECT account_id FROM statuses WHERE id = ?1)
				WHERE status_id IN (SELECT value FROM json_each(?2))`,
        focal,
        JSON.stringify(posts.slice(0, -1)),
      );
      for (let i = 0; i < 12; i++) {
        const booster = await remoteAccount(h.store, `booster${i}`);
        await maximalAccount(h, booster, fill, false);
        await sql(
          h.store,
          `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at)
					VALUES (?1, 'https://remote.example/boosts/' || ?1, ?2, ?3, 'public', '', ?4)`,
          nextId(),
          booster,
          focal,
          new Date(NOW).toISOString(),
        );
        await sql(h.store, "INSERT INTO favourites (account_id, status_id) VALUES (?, ?)", booster, focal);
      }
      for (const kind of ["quotes", "reblogs", "favourites"] as const) {
        const read = await h.store.webStatusPage(BUILD, {
          handle: "alice",
          id: focal,
          now: NOW,
          tab: { kind, cursor: null },
        });
        if (read.status !== "ok" || read.thread === null) {
          throw new Error("a page read failed");
        }
        const { list } = read.thread;
        const shown = "accounts" in list ? list.accounts.length : list.stub === null ? -1 : 0;
        expect([kind, shown > ("accounts" in list ? 0 : -1) && shown < 12]).toEqual([kind, true]);
        expect([kind, read.thread.paging.more]).toEqual([kind, true]);
        expect(jsonBytes(read), kind).toBeLessThanOrEqual(WEB_PAGE_BYTES);
        const page = await measure(h, `/@alice/${focal}/${kind}`, read);
        console.info(`An interaction tab at the maxima, ${fill} fill: ${JSON.stringify(page)}`);
        expect(page.images, kind).toBeLessThanOrEqual(512);
        expect(page.perField, kind).toBeLessThanOrEqual(64);
        expect(page.html, kind).toBeLessThanOrEqual(htmlCeiling(page.json));
      }
    }, 600_000);
  }

  // In the order docs/response-inventory.md gives.
  it("bound a status page with a full compact thread by the HTML ceiling", async () => {
    const { h, alice, bob, compactPost } = await compactWorld();
    const replyTo = (id: string, parent: string) =>
      sql(
        h.store,
        `UPDATE statuses SET in_reply_to_id = ?2, in_reply_to_uri = (SELECT uri FROM statuses WHERE id = ?2)
				WHERE id = ?1`,
        id,
        parent,
      );
    let parent: string | null = null;
    for (let i = 0; i < 41; i++) {
      const id = await compactPost(i % 2 === 0 ? alice.id : bob, i % 2 === 1);
      if (parent !== null) {
        await replyTo(id, parent);
      }
      parent = id;
    }
    const focal = await compactPost(alice.id, false);
    await replyTo(focal, parent!);
    for (let i = 0; i < REPLIES_PAGE_SIZE + 5; i++) {
      await replyTo(await compactPost(i % 2 === 0 ? alice.id : bob, i % 2 === 1), focal);
    }
    const read = await h.store.webStatusPage(BUILD, {
      handle: "alice",
      id: focal,
      now: NOW,
      tab: { kind: "replies", cursor: null },
    });
    if (read.status !== "ok" || read.thread === null) {
      throw new Error("a page read failed");
    }
    expect(jsonBytes(read)).toBeLessThanOrEqual(WEB_PAGE_BYTES);
    expect(read.thread.ancestors.length).toBeGreaterThan(0);
    expect(read.thread.ancestors.length).toBeLessThanOrEqual(40);
    const replies = read.thread.list.kind === "replies" ? read.thread.list : null;
    expect(replies!.statuses.length + (replies!.stub === null ? 0 : 1)).toBeGreaterThan(0);
    expect(read.thread.paging.more).toBe(true);
    const page = await measure(h, `/@alice/${focal}`, read);
    console.info(
      `A status page with a compact thread: ${JSON.stringify(page)}, ancestors ${read.thread.ancestors.length}, replies ${replies!.statuses.length}`,
    );
    expect(page.images).toBeLessThanOrEqual(512);
    expect(page.perField).toBeLessThanOrEqual(64);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);

  // An image's description is rendered twice (its alt and its ALT badge's popover), so the read charges the second
  // copy; players name themselves by the popover's text, one copy.
  it("bound a feed of described images and players by the HTML ceiling", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    for (let n = 0; n < PROFILE_PAGE_SIZE; n++) {
      const id = nextId();
      await sql(
        h.store,
        `INSERT INTO statuses (id, uri, url, account_id, visibility, spoiler_text, content, published_at, emojis)
				VALUES (?, ?, NULL, ?, 'public', '', '<p>x</p>', ?, NULL)`,
        id,
        `https://kopje.test/ap/o/${id}`,
        alice.id,
        new Date(NOW - 60_000).toISOString(),
      );
      const types = n % 4 === 0 ? ["image", "video", "audio", "image"] : ["image", "image", "image", "image"];
      for (let i = 0; i < MAX_STATUS_MEDIA; i++) {
        await sql(
          h.store,
          `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, preview_url, description)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          nextId(),
          alice.id,
          id,
          i,
          types[i % types.length]!,
          `https://m.example/${id}/${i}`,
          `https://m.example/${id}/p${i}`,
          "&".repeat(MAX_MEDIA_DESCRIPTION_LENGTH),
        );
      }
    }
    const read = await h.store.webProfilePage(BUILD, {
      handle: "alice",
      tab: { kind: "posts" },
      cursor: null,
      now: NOW,
    });
    if (read.status !== "ok") {
      throw new Error("a page read failed");
    }
    const page = await measure(h, "/@alice", read);
    const counted = page.json + read.statuses.reduce((sum, status) => sum + altCopyBytes(status), 0);
    console.info(`A feed of described media: ${JSON.stringify({ ...page, counted })}`);
    expect(counted).toBeGreaterThan(page.json);
    expect(counted).toBeLessThanOrEqual(WEB_PAGE_BYTES);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(counted));
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(WEB_PAGE_BYTES));
  }, 600_000);

  it("bound a full compact feed, stopped by its page size, by the HTML ceiling", async () => {
    const { h, alice, compactPost } = await compactWorld();
    for (let i = 0; i < PROFILE_PAGE_SIZE + 5; i++) {
      await compactPost(alice.id, false);
    }
    const profileRead = await h.store.webProfilePage(BUILD, {
      handle: "alice",
      tab: { kind: "posts" },
      cursor: null,
      now: NOW,
    });
    const tagRead = await h.store.webTagPage(BUILD, { name: "walks", cursor: null, now: NOW });
    if (profileRead.status !== "ok" || tagRead.status !== "ok") {
      throw new Error("a page read failed");
    }
    for (const read of [profileRead, tagRead]) {
      expect(jsonBytes(read)).toBeLessThanOrEqual(WEB_PAGE_BYTES);
      expect(read.statuses).toHaveLength(20);
      expect(read.paging.more).toBe(true);
      expect(read.statuses.every((status) => status.quote !== null && status.poll?.options.length === 100)).toBe(true);
    }
    const pages = [await measure(h, "/@alice", profileRead), await measure(h, "/tags/walks", tagRead)];
    console.info(`A full compact feed: ${JSON.stringify(pages)}`);
    for (const page of pages) {
      // 20 nested quotes, and a fill for each of the 100 choices of the 20 posts' and the 20 quotes' polls.
      expect([page.path, page.quotes, page.bars]).toEqual([page.path, 20, 4_000]);
      expect(page.html, page.path).toBeGreaterThan(page.json);
      expect(page.images, page.path).toBeLessThanOrEqual(512);
      expect(page.html, page.path).toBeLessThanOrEqual(htmlCeiling(page.json));
    }
  }, 600_000);
});

// 'all' uses U+0001, the character JSON escapes the most (six bytes). The first row is written whole and the others
// copied from it inside SQLite.
async function versions(h: Harness, id: string, count: number, parts: "content" | "all" | "compact"): Promise<void> {
  const all = parts === "all";
  const compact = parts === "compact";
  const media = (description: string | null, type: string, url: (i: number, size: string) => string) =>
    Array.from({ length: MAX_STATUS_MEDIA }, (_, i) => ({
      id: String(i),
      type,
      url: url(i, "full"),
      preview_url: url(i, "small"),
      description,
      meta: { small: { width: 640, height: 360 } },
    }));
  const first = await sql<{ id: number }>(
    h.store,
    `INSERT INTO status_edits (status_id, content, spoiler_text, sensitive, media_json, poll_options, created_at, emojis)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    id,
    all
      ? `<p>${C.repeat(Math.floor((CONTENT_JSON_BYTES - 9) / 6))}</p>`
      : compact
        ? "<p>:a:</p>"
        : `<p>${"&amp;".repeat((STATUS_CONTENT_BYTES - 9) / 5)}</p>`,
    all ? C.repeat(Math.floor((SPOILER_JSON_BYTES - 2) / 6)) : "",
    all ? 1 : 0,
    JSON.stringify(
      all
        ? media(C.repeat(MAX_MEDIA_DESCRIPTION_LENGTH), "image", (i, size) =>
            ampersands(`https://media.example/${id}/${i}/${size}`, MEDIA_URL_LIMIT),
          )
        : compact
          ? media(null, "video", (i, size) => `https://m.example/${i}/${size}`)
          : [],
    ),
    all || compact
      ? JSON.stringify(
          Array.from({ length: MAX_REMOTE_OPTIONS }, (_, i) =>
            compact ? String.fromCodePoint(0x4e00 + i) : C.repeat(MAX_REMOTE_OPTION_LENGTH),
          ),
        )
      : null,
    new Date(NOW - count * 1000).toISOString(),
    all ? snapshot("escape", STATUS_EMOJIS_BYTES) : compact ? JSON.stringify([["a", "https://e.example/a.png"]]) : null,
  );
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
		INSERT INTO status_edits (status_id, content, spoiler_text, sensitive, media_json, poll_options, created_at, emojis)
		SELECT e.status_id, e.content, e.spoiler_text, e.sensitive, e.media_json, e.poll_options,
			strftime('%Y-%m-%dT%H:%M:%fZ', e.created_at, '+' || n.i || ' seconds'), e.emojis
		FROM n, status_edits e WHERE e.id = ?1 ORDER BY n.i`,
    first[0]!.id,
    count,
  );
  await sql(h.store, "UPDATE statuses SET edited_at = ? WHERE id = ?", new Date(NOW).toISOString(), id);
}

const C = "\u0001";

// statusHistory, within ANSWER_BYTES.
async function apiVersions(h: Harness, id: string): Promise<Omit<StatusEdit, "account">[]> {
  const response = await h.request(`/api/v1/statuses/${id}/history`);
  expect(response.status).toBe(200);
  return (await response.json<StatusEdit[]>()).toReversed().map((version) => {
    const { account, ...rest } = version;
    expect(account.username).toBe("alice");
    return rest;
  });
}

// The frame reserves the count of left-out versions at its longest (Number.MAX_SAFE_INTEGER).
const leftOutSlack = (leftOut: number) => String(Number.MAX_SAFE_INTEGER).length - String(leftOut).length;

describe("the edit history at the maxima", () => {
  it("admits whole versions newest first within WEB_HISTORY_BYTES and counts the rest", async () => {
    const h = await community(["alice"]);
    // A short head, so the share, not the page budget, stops admission.
    const focal = await maximalStatusHead(h, h.users.alice.id, "short");
    await versions(h, focal, MAX_STATUS_EDITS, "content");
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: REPLIES });
    if (read.status !== "ok" || read.history === null) {
      throw new Error("the status page read failed");
    }
    const { history } = read;
    const expected = await apiVersions(h, focal);
    const shown = history.versions.length;
    const taken = history.versions.reduce((sum, version) => sum + itemBytes(version), 0);
    expect(shown).toBe(3);
    expect(history.versions).toEqual(expected.slice(0, shown));
    expect(taken).toBeLessThanOrEqual(WEB_HISTORY_BYTES);
    expect(taken + itemBytes(expected[shown])).toBeGreaterThan(WEB_HISTORY_BYTES);
    expect(history.leftOut).toBe(MAX_STATUS_EDITS - shown);
    expect(jsonBytes(read)).toBeLessThanOrEqual(WEB_PAGE_BYTES);
    const { figures: page, html, doc } = await measured(h, `/@alice/${focal}`, read);
    const dialog = query(doc, "dialog").filter((d) => attr(d, "id") === "history");
    expect(dialog).toHaveLength(1);
    expect(query(dialog[0]!, "strong").map((label) => textOf(label))).toEqual([
      "Current version",
      "Earlier version",
      "Earlier version",
    ]);
    expect(html).toContain(`${MAX_STATUS_EDITS - shown} older versions are not shown.`);
    console.info(`History within its share: ${JSON.stringify({ shown, taken, ...page })}`);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);

  it("leaves out every version past its share: versions with every part at its bound", async () => {
    const h = await community(["alice"]);
    const focal = await maximalStatusHead(h, h.users.alice.id, "short");
    await versions(h, focal, MAX_STATUS_EDITS, "all");
    const [newest] = await apiVersions(h, focal);
    // One version at every bound passes the share alone.
    expect(itemBytes(newest)).toBeGreaterThan(WEB_HISTORY_BYTES);
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: REPLIES });
    expect(read.status === "ok" && read.history).toEqual({ versions: [], leftOut: MAX_STATUS_EDITS });
    const { figures: page, html, doc } = await measured(h, `/@alice/${focal}`, read);
    expect(html).toContain(`${MAX_STATUS_EDITS} older versions are not shown.`);
    expect(query(doc, "ol")).toHaveLength(0);
    console.info(`History of versions at every bound: ${JSON.stringify({ version: itemBytes(newest), ...page })}`);
    expect(page.json).toBeLessThanOrEqual(WEB_PAGE_BYTES);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);

  it("bounds a full history of compact versions by the HTML ceiling", async () => {
    const h = await community(["alice"]);
    const focal = await maximalStatusHead(h, h.users.alice.id, "short");
    await versions(h, focal, MAX_STATUS_EDITS, "compact");
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: REPLIES });
    expect(read.status === "ok" && read.history?.versions.length).toBe(MAX_STATUS_EDITS);
    const { figures: page, doc } = await measured(h, `/@alice/${focal}`, read);
    expect(query(doc, "video")).toHaveLength(MAX_STATUS_EDITS * MAX_STATUS_MEDIA);
    expect(query(doc, "ul", "opts").flatMap((list) => query(list, "li"))).toHaveLength(
      MAX_STATUS_EDITS * MAX_REMOTE_OPTIONS,
    );
    console.info(`A full history of compact versions: ${JSON.stringify(page)}`);
    expect(page.images).toBeLessThanOrEqual(512);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);

  it("admits no version beside a head past WEB_PAGE_BYTES, and counts them all", async () => {
    const h = await community(["alice"]);
    // The head alone passes the page budget.
    const focal = await maximalStatusHead(h, h.users.alice.id, "capped");
    await sql(
      h.store,
      "UPDATE polls SET options = ? WHERE status_id = ?",
      JSON.stringify(Array.from({ length: MAX_REMOTE_OPTIONS }, () => C.repeat(MAX_REMOTE_OPTION_LENGTH))),
      focal,
    );
    await sql(
      h.store,
      "UPDATE media_attachments SET description = ? WHERE status_id = ?",
      C.repeat(MAX_MEDIA_DESCRIPTION_LENGTH),
      focal,
    );
    await versions(h, focal, MAX_STATUS_EDITS, "compact");
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: REPLIES });
    if (read.status !== "ok") {
      throw new Error("the status page read failed");
    }
    expect(jsonBytes(read.value) + jsonBytes(read.parent)).toBeGreaterThan(WEB_PAGE_BYTES);
    expect(read.history).toEqual({ versions: [], leftOut: MAX_STATUS_EDITS });
    const page = await measure(h, `/@alice/${focal}`, read);
    console.info(`History beside a head past the page budget: ${JSON.stringify(page)}`);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);

  it("takes no more than the page budget leaves beside a head at its bounds", async () => {
    const h = await community(["alice"]);
    // Less than the share is left of WEB_PAGE_BYTES.
    const focal = await maximalStatusHead(h, h.users.alice.id, "capped");
    await versions(h, focal, MAX_STATUS_EDITS, "content");
    const read = await h.store.webStatusPage(BUILD, { handle: "alice", id: focal, now: NOW, tab: REPLIES });
    if (read.status !== "ok" || read.history === null) {
      throw new Error("the status page read failed");
    }
    const { history } = read;
    const expected = await apiVersions(h, focal);
    const shown = history.versions.length;
    const json = jsonBytes(read);
    const taken = history.versions.reduce((sum, version) => sum + itemBytes(version), 0);
    expect(WEB_PAGE_BYTES - (json - taken)).toBeLessThan(WEB_HISTORY_BYTES);
    expect(history.versions).toEqual(expected.slice(0, shown));
    expect(history.leftOut).toBe(MAX_STATUS_EDITS - shown);
    // The frame reserved leftOutSlack more.
    expect(json).toBeLessThanOrEqual(WEB_PAGE_BYTES);
    expect(json + itemBytes(expected[shown]) + leftOutSlack(history.leftOut)).toBeGreaterThan(WEB_PAGE_BYTES);
    const page = await measure(h, `/@alice/${focal}`, read);
    console.info(`History beside a head at its bounds: ${JSON.stringify({ shown, taken, ...page })}`);
    expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
  }, 600_000);
});

async function maximalStatusHead(h: Harness, alice: string, head: "short" | "capped"): Promise<string> {
  if (head === "capped") {
    const bob = await remoteAccount(h.store, "bob");
    await maximalAccount(h, alice, "escape", true);
    await maximalAccount(h, bob, "escape", false);
    const quoted = await maximalStatus(h, bob, "escape", true);
    const focal = await maximalStatus(h, alice, "escape", false);
    await acceptQuote(h, focal, quoted);
    return focal;
  }
  const id = nextId();
  await sql(
    h.store,
    `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
		VALUES (?, ?, ?, 'public', '<p>now</p>', ?)`,
    id,
    `https://kopje.test/ap/o/${id}`,
    alice,
    new Date(NOW - 3_600_000).toISOString(),
  );
  return id;
}

// The members admitted stop at WEB_PAGE_BYTES, short of all of them; the page has no pager.
describe("the collection page at the maxima", () => {
  for (const fill of ["emoji", "escape"] as const) {
    it(`bound the HTML by its read and the page budget, ${fill} fill`, async () => {
      const h = await community(["alice"]);
      const { alice } = h.users;
      await maximalAccount(h, alice.id, fill, true);
      const id = nextId();
      const at = new Date(NOW).toISOString();
      await sql(
        h.store,
        `INSERT INTO collections (id, account_id, local, name, description, language, tag, sensitive, discoverable,
					created_at, updated_at)
				VALUES (?, ?, 1, ?, ?, 'en', ?, 0, 1, ?, ?)`,
        id,
        alice.id,
        "&".repeat(COLLECTION_NAME_LENGTH.local),
        "&".repeat(COLLECTION_DESCRIPTION_LENGTH.local),
        "\u{20000}".repeat(MAX_TAG_LENGTH),
        at,
        at,
      );
      for (let i = 0; i < COLLECTION_MAX_ITEMS; i++) {
        const member = await seedAccount(h.store, { username: `m${i}` });
        await maximalAccount(h, member, fill, true);
        await sql(
          h.store,
          `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
					VALUES (?, ?, ?, 1, ?, ?, ?)`,
          nextId(),
          id,
          member,
          i + 1,
          at,
          at,
        );
      }
      const read = await h.store.webCollectionPage(BUILD, { id });
      if (read.status !== "ok") {
        throw new Error("a page read failed");
      }
      expect(new TextEncoder().encode(read.collection.tag?.name).length).toBe(TAG_NAME_BYTES);
      expect(read.collection.items).toHaveLength(COLLECTION_MAX_ITEMS);
      expect(read.accounts.length).toBeGreaterThan(0);
      expect(read.accounts.length).toBeLessThan(COLLECTION_MAX_ITEMS);
      const page = await measure(h, `/collections/${id}`, read);
      console.info(`The collection page at the maxima, ${fill} fill: ${JSON.stringify(page)}`);
      expect(page.json).toBeLessThanOrEqual(WEB_PAGE_BYTES);
      expect(page.images).toBeLessThanOrEqual(512);
      expect(page.perField).toBeLessThanOrEqual(64);
      expect(page.html).toBeLessThanOrEqual(htmlCeiling(page.json));
    }, 600_000);
  }
});

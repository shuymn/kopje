import { expect } from "vitest";

import { jsonBytes } from "../src/domain/answer-budget";
import { LONGEST_STATUS_STUB } from "../src/domain/web-pages/budget";
import { pageCursor, type Paging } from "../src/domain/web-pages/paging";
import type { Site } from "../src/domain/web-pages/site";
import type { StoreStub } from "../src/platform/store-client";
import { STRINGS } from "../src/web/strings";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { attr, type Document, type Element, one, parseHtml, query, text } from "./web-dom";
import { olderOf } from "./web-helpers";

type ListPage = { stub: { id: string } | null; statuses: readonly { id: string }[]; paging: Paging };

// Every page moves on: its continuation is the last item it consumed.
export async function walkProfile<P extends ListPage>(read: (maxId: string | null) => Promise<P>, requests = 100) {
  const seen: string[] = [];
  const pages: { shown: number; stub: boolean }[] = [];
  let maxId: string | null = null;
  for (let request = 0; ; request++) {
    expect(request).toBeLessThan(requests);
    const page = await read(maxId);
    const ids = [...(page.stub === null ? [] : [page.stub.id]), ...page.statuses.map((status) => status.id)];
    seen.push(...ids);
    pages.push({ shown: page.statuses.length, stub: page.stub !== null });
    maxId = olderOf(page);
    if (maxId === null) {
      break;
    }
    expect(ids.length).toBeGreaterThan(0);
    expect(maxId).toBe(ids.at(-1));
  }
  return { seen, pages };
}

export async function pinStatuses(store: StoreStub, account: string, ids: readonly string[]): Promise<void> {
  for (const [i, id] of ids.entries()) {
    await sql(
      store,
      "INSERT INTO status_pins (account_id, status_id, created_at) VALUES (?, ?, ?)",
      account,
      id,
      new Date(NOW - 1000 * (ids.length - i)).toISOString(),
    );
  }
}

export function profileFrameBytes(site: Site): number {
  return jsonBytes({
    status: "ok",
    account: null,
    pins: [],
    statuses: [],
    stub: LONGEST_STATUS_STUB,
    parents: {},
    paging: { newest: "9".repeat(19), oldest: "9".repeat(19), more: true },
    site,
  });
}

export function tagFrameBytes(tag: string, site: Site): number {
  return jsonBytes({
    status: "ok",
    tag,
    statuses: [],
    stub: LONGEST_STATUS_STUB,
    parents: {},
    paging: { newest: "9".repeat(19), oldest: "9".repeat(19), more: true },
    site,
  });
}

export function viaRoute(h: { request: (path: string) => Promise<Response> }) {
  return async (url: string) => {
    const response = await h.request(url);
    expect([url, response.status]).toEqual([url, 200]);
    return response.text();
  };
}

export function pagerLinks(main: Element, texts: { newer: string; older: string }) {
  const pager = query(main, "nav", "pager")[0];
  const link = (name: string) =>
    pager === undefined
      ? null
      : (query(pager, "a")
          .filter((a) => attr(a, "aria-label") === name)
          .map((a) => attr(a, "href"))[0] ?? null);
  return { newer: link(texts.newer), older: link(texts.older) };
}

export function cardLink(article: Element): string {
  const link = query(query(article, "p", "meta")[0] ?? article, "a")[0];
  expect(link, "a card links its post").toBeDefined();
  return attr(link!, "href") ?? "";
}

export function cursorsOf(main: Element): string[] {
  return query(main, "a").flatMap((a) => {
    const params = new URL(attr(a, "href") ?? "", "https://kopje.test").searchParams;
    return ["max_id", "min_id"].flatMap((name) => params.getAll(name));
  });
}

export function cursorOf(url: string) {
  const params = new URL(url, "https://kopje.test").searchParams;
  return pageCursor(params.get("max_id"), params.get("min_id"));
}

// Every cursor is a candidate or a boundary one step from the page's own cursor (src/web/view/pager.ts).
export function expectCursors(url: string, cursors: readonly string[], candidates: ReadonlySet<string>) {
  const own = cursorOf(url);
  const x = own === null ? null : BigInt("maxId" in own ? own.maxId : own.minId);
  for (const cursor of cursors) {
    const boundary = x !== null && (BigInt(cursor) === x + 1n || BigInt(cursor) === x - 1n);
    expect([url, cursor, candidates.has(cursor) || boundary]).toEqual([url, cursor, true]);
  }
}

export function shownAccounts(html: string, pager: { newer: string; older: string }) {
  const main = one(parseHtml(html), "main");
  const list = query(main, "ul", "accounts")[0];
  const items =
    list === undefined
      ? []
      : query(list, "li").map((li) => {
          const link = query(li, "a", "name")[0];
          expect(link, "a row links its account").toBeDefined();
          return attr(link!, "href") ?? "";
        });
  return { items, ...pagerLinks(main, pager), empty: query(main, "p", "muted").map(text) };
}

export function shownFeed(page: string | Document) {
  const main = one(typeof page === "string" ? parseHtml(page) : page, "main");
  const pins: string[] = [];
  const items: string[] = [];
  for (const article of query(main, "article")) {
    const link = query(query(article, "p", "meta")[0]!, "a")[0];
    expect(link, "a card links its post").toBeDefined();
    const label = query(article, "p", "label")[0];
    (label !== undefined && text(label) === STRINGS.post.pinned ? pins : items).push(attr(link!, "href") ?? "");
  }
  const replyTo = query(main, "p", "reply-to").flatMap((p) => query(p, "a").map((a) => attr(a, "href") ?? ""));
  return { pins, items, replyTo, ...pagerLinks(main, STRINGS.pager) };
}

type ShownPage = { items: string[]; newer: string | null; older: string | null };

export async function walkPages<P extends ShownPage>(
  get: (url: string) => Promise<string>,
  base: string,
  shown: (html: string) => P,
  check: (url: string, page: P) => void = () => {},
) {
  const pages: string[] = [];
  const visited = new Set<string>();
  const open = async (url: string) => {
    expect(visited.has(url), `${url} is visited once a walk`).toBe(false);
    visited.add(url);
    expect(visited.size).toBeLessThan(200);
    const html = await get(url);
    pages.push(html);
    const page = shown(html);
    check(url, page);
    return page;
  };
  const down: string[] = [];
  const sizes: number[] = [];
  let url = base;
  let page = await open(base);
  const first = page;
  for (;;) {
    down.push(...page.items);
    sizes.push(page.items.length);
    if (page.older === null) {
      break;
    }
    url = page.older;
    page = await open(url);
  }
  visited.clear();
  visited.add(url);
  const upPages: string[][] = [page.items];
  while (page.newer !== null) {
    page = await open(page.newer);
    upPages.push(page.items);
  }
  return { down, up: upPages.toReversed().flat(), sizes, first, pages };
}

// Each side a pager offers leads to a full page, never an empty one past either end.
export function expectFullPages(
  walked: { sizes: number[]; pages: string[]; down: string[]; up: string[] },
  size: number,
  pages: number,
) {
  expect(walked.sizes).toEqual(Array.from({ length: pages }, () => size));
  expect(walked.pages).toHaveLength(2 * pages - 1);
  expect(new Set(walked.down).size).toBe(size * pages);
  expect(walked.up).toEqual(walked.down);
}

export async function walkFeed(get: (url: string) => Promise<string>, base: string) {
  const walked = await walkPages(get, base, shownFeed, (url, page) => {
    expect(url === base || page.pins.length === 0, `${url} shows no pins`).toBe(true);
  });
  return { ...walked, pins: walked.first.pins };
}

import type { Context } from "hono";
import type { Child } from "hono/jsx";

import type { StatusRecord, StoredAccount } from "../core/model";
import { cursorId, type TimelineScope } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { acctOf, presentStatus } from "../mastodon/presenters";
import type { Status } from "../mastodon/types";
import { L1Context } from "../web/components/layout";
import { l1Headers, PUBLIC_HEADERS } from "../web/headers";
import { ErrorView } from "../web/pages/message";
import type { PageCursor, Paging, ParentLink, Site } from "../web/types";
import { page, siteOf, type Web } from "./context";

// What every public page shares (docs/web-pages.md). VIS-4: each reads as an anonymous viewer, so no helper here takes
// a session or a viewer.

export const PAGE_SIZE = 20;

export const EMPTY_PAGING: Paging = { newest: null, oldest: null, more: false };

// Mastodon 4.7.5's account and status routes (config/routes.rb:160-177), as Rails matches them.
const MASTODON_ACCOUNT_ROUTES: readonly RegExp[] = [
  "@NAME",
  "@NAME/SEGMENT",
  "@NAME/tagged/SEGMENT",
  "@NAME/SEGMENT/embed",
  "@NAME/wrapstodon/SEGMENT/SEGMENT",
].map(
  (route) => new RegExp(`^/${route.replaceAll("NAME", "[^@/.]+").replaceAll("SEGMENT", "[^/.?]+")}(?:\\.[^/.?]+)?$`),
);

// Whether Mastodon answers the URL with its web app's shell, which is `noindex`: a `/@…` path none of its account
// routes takes. The path is squeezed and loses a trailing `/` first, as Rails' router does.
export function mastodonShell(url: string): boolean {
  const squeezed = new URL(url).pathname.replace(/\/{2,}/g, "/");
  const path = squeezed.length > 1 && squeezed.endsWith("/") ? squeezed.slice(0, -1) : squeezed;
  return /^\/@[^/]/.test(path) && !MASTODON_ACCOUNT_ROUTES.some((route) => route.test(path));
}

// Only a page that loads the L1 bundle links it and names it in its CSP.
export function l1Page(c: Context<Web>, site: Site, element: Child) {
  return page(c, <L1Context.Provider value={true}>{element}</L1Context.Provider>, 200, l1Headers(site.domain));
}

// The same answer for a missing page and for one an anonymous viewer may not read.
export function missing(c: Context<Web>, site: Site) {
  return page(c, <ErrorView chrome={site} status={404} shell={mastodonShell(c.req.url)} />, 404, PUBLIC_HEADERS);
}

export async function siteFor(c: Context<Web>): Promise<Site> {
  return siteOf((await coreStore(c.env).instance()).config, c.req.url);
}

// The local account a `/@name` or `/@name@this-domain` path names; null for any other handle.
export async function ownerOf(c: Context<Web>, handle: string): Promise<{ site: Site; account: StoredAccount | null }> {
  const [username = "", host, ...rest] = handle.slice(1).split("@");
  const store = coreStore(c.env);
  const [{ config }, found] = await Promise.all([store.instance(), store.account("username", username)]);
  const site = siteOf(config, c.req.url);
  const local = rest.length === 0 && (host === undefined || host.toLowerCase() === site.domain);
  return { site, account: local ? found : null };
}

export function pageCursor(c: Context<Web>): PageCursor {
  const digits = (value: string | undefined) => (value !== undefined && cursorId(value) !== null ? value : null);
  const maxId = digits(c.req.query("max_id"));
  if (maxId !== null) {
    return { maxId };
  }
  const minId = digits(c.req.query("min_id"));
  return minId === null ? null : { minId };
}

// The page's bounds as CoreStore's lists take them.
export function cursorBounds(cursor: PageCursor): { maxId: string | null; minId: string | null } {
  return {
    maxId: cursor !== null && "maxId" in cursor ? cursorId(cursor.maxId) : null,
    minId: cursor !== null && "minId" in cursor ? cursorId(cursor.minId) : null,
  };
}

export function pagingOf(ids: readonly string[], more: boolean): Paging {
  const sorted = ids.toSorted();
  return { newest: sorted.at(-1) ?? null, oldest: sorted[0] ?? null, more };
}

export function parentLink(record: StatusRecord): ParentLink | null {
  const parent = record.parent;
  return parent === null || parent.url === null ? null : { url: parent.url, acct: acctOf(parent) };
}

export type PublicFeed = { statuses: Status[]; parents: Record<string, ParentLink>; paging: Paging };

// One page of a list as an anonymous viewer reads it, with each reply's parent it may show.
export async function publicFeed(
  c: Context<Web>,
  site: Site,
  scope: TimelineScope,
  cursor: PageCursor,
  only: { excludeReplies?: boolean; onlyMedia?: boolean } = {},
): Promise<PublicFeed> {
  const { statuses: records, more } = await coreStore(c.env).timeline({
    scope,
    viewerId: null,
    origin: null,
    excludeReplies: only.excludeReplies ?? false,
    excludeReblogs: false,
    onlyMedia: only.onlyMedia ?? false,
    ...cursorBounds(cursor),
    sinceId: null,
    limit: PAGE_SIZE,
  });
  const parents: Record<string, ParentLink> = {};
  for (const record of records) {
    const link = parentLink(record);
    if (link !== null && record.in_reply_to_id !== null) {
      parents[record.in_reply_to_id] = link;
    }
  }
  return {
    statuses: records.map((record) => presentStatus(record, site.domain, null)),
    parents,
    paging: pagingOf(
      records.map((record) => record.id),
      more,
    ),
  };
}

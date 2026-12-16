import type { Context, Hono } from "hono";

import type { StatusRecord } from "../core/model";
import { coreStore } from "../db/core-store";
import { embedHtml } from "../mastodon/oembed";
import { presentAccount, presentStatus, statusVersions } from "../mastodon/presenters";
import { httpUrl, publicHostname } from "../platform/http-url";
import { embedHeaders, HANDOFF_HEADERS } from "../web/headers";
import { EmbedPage } from "../web/pages/embed";
import { HandoffFormPage, HandoffPage } from "../web/pages/handoff";
import { StatusPage } from "../web/pages/status";
import type { PageCursor, PageHistory, Site, StatusTabKind, TabList, Thread } from "../web/types";
import { emojiAllowance } from "../web/view/emoji";
import { accountPreview, accountTarget, statusPreview, statusTarget } from "../web/view/remote";
import { page, type Web } from "./context";
import {
  cursorBounds,
  mastodonShell,
  missing,
  ownerOf,
  PAGE_SIZE,
  pageCursor,
  pagingOf,
  parentLink,
  publicFeed,
  scriptedPage,
} from "./public-pages";

// A local status's public pages: the status with its thread, its embed, the handoff to another server, and oEmbed.
// Each serves a public or unlisted status only, under its author's handle.

const STATUS = "/:handle{@[^/]+}/:id{[0-9]{1,19}}";

// The versions an edit history shows, newest first; older ones are counted, not shown.
const HISTORY_VERSIONS = 20;

const OEMBED_WIDTH = 400;

type Owned = Awaited<ReturnType<typeof ownerOf>> & { record: StatusRecord | null };

async function publicStatus(c: Context<Web>, handle: string, id: string): Promise<Owned> {
  const [owner, record] = await Promise.all([ownerOf(c, handle), coreStore(c.env).status(id, null)]);
  // A boost has no page of its own.
  const own = record !== null && record.is_local === 1 && record.account_id === owner.account?.id;
  return { ...owner, record: own && record.reblog === null ? record : null };
}

function historyOf(record: StatusRecord, domain: string): PageHistory | null {
  if (record.edited_at === null) {
    return null;
  }
  const versions = statusVersions(record, domain).toReversed();
  return {
    versions: versions.slice(0, HISTORY_VERSIONS),
    leftOut: Math.max(0, versions.length - HISTORY_VERSIONS),
  };
}

// The accounts that boosted or favourited the status, newest account first.
async function interactorsThread(
  c: Context<Web>,
  site: Site,
  id: string,
  kind: "reblogs" | "favourites",
  cursor: PageCursor,
): Promise<Thread> {
  const page = await coreStore(c.env).statusInteractors({
    statusId: id,
    list: kind,
    viewerId: null,
    ...cursorBounds(cursor),
    sinceId: null,
    limit: PAGE_SIZE,
  });
  const accounts = page?.accounts ?? [];
  const paging = pagingOf(
    accounts.map((account) => account.id),
    page?.more ?? false,
  );
  const list: TabList = { kind, accounts: accounts.map((account) => presentAccount(account, site.domain)) };
  return { ancestors: [], list, paging };
}

async function quotesThread(c: Context<Web>, site: Site, id: string, cursor: PageCursor): Promise<Thread> {
  const { statuses, parents, paging } = await publicFeed(c, site, { kind: "quotes", statusId: id }, cursor);
  return { ancestors: [], list: { kind: "quotes", statuses, parents }, paging };
}

function threadOf(c: Context<Web>, site: Site, id: string, kind: StatusTabKind, cursor: PageCursor): Promise<Thread> {
  if (kind === "replies") {
    return repliesThread(c, site, id, cursor);
  }
  return kind === "quotes" ? quotesThread(c, site, id, cursor) : interactorsThread(c, site, id, kind, cursor);
}

async function repliesThread(c: Context<Web>, site: Site, id: string, cursor: PageCursor): Promise<Thread> {
  const [context, replies] = await Promise.all([
    coreStore(c.env).statusContext(id, null),
    publicFeed(c, site, { kind: "replies", statusId: id }, cursor),
  ]);
  return {
    ancestors: (context?.ancestors ?? []).map((ancestor) => presentStatus(ancestor, site.domain, null)),
    list: { kind: "replies", statuses: replies.statuses },
    paging: replies.paging,
  };
}

async function statusPage(c: Context<Web>, handle: string, id: string, kind: StatusTabKind) {
  const { site, record } = await publicStatus(c, handle, id);
  if (record === null) {
    return missing(c, site);
  }
  const cursor = pageCursor(c);
  const status = presentStatus(record, site.domain, null);
  const thread = await threadOf(c, site, id, kind, cursor);
  return scriptedPage(
    c,
    site,
    <StatusPage
      status={status}
      parent={parentLink(record)}
      history={historyOf(record, site.domain)}
      site={site}
      thread={{ ...thread, cursor }}
      embed={embedHtml(status, site.domain)}
      shell={mastodonShell(c.req.url)}
    />,
  );
}

// The handoff never fetches, stores or redirects: a refused `server` is the same form with its refusal, whatever was
// given.
async function interact(c: Context<Web>, handle: string, id: string | null) {
  const { site, account, record }: Owned =
    id === null ? { ...(await ownerOf(c, handle)), record: null } : await publicStatus(c, handle, id);
  if (account === null || (id !== null && record === null)) {
    return missing(c, site);
  }
  const allowance = emojiAllowance();
  const owner = presentAccount(account, site.domain);
  const status = record === null ? null : presentStatus(record, site.domain, null);
  const target =
    status === null
      ? accountTarget(owner, site.domain, allowance)
      : statusTarget({ uri: status.uri, url: status.url ?? status.uri, path: `/@${owner.username}/${status.id}` });
  const server = c.req.query("server");
  if (server === undefined) {
    return page(c, <HandoffFormPage site={site} target={target} problem={false} />, 200, HANDOFF_HEADERS);
  }
  const host = publicHostname(server);
  if (host === null) {
    return page(c, <HandoffFormPage site={site} target={target} problem />, 422, HANDOFF_HEADERS);
  }
  const preview =
    status === null ? accountPreview(owner, site.domain, target) : statusPreview(status, site.domain, allowance);
  return page(c, <HandoffPage site={site} target={target} preview={preview} host={host} />, 200, HANDOFF_HEADERS);
}

function dimension(value: string | undefined): number | null {
  const pixels = Number.parseInt(value ?? "", 10);
  return Number.isInteger(pixels) && pixels > 0 ? pixels : null;
}

export function registerStatusPages(app: Hono<Web>): void {
  app.get(`/:handle{@[^/]+}/interact`, (c) => interact(c, c.req.param("handle"), null));
  app.get(`${STATUS}/interact`, (c) => interact(c, c.req.param("handle"), c.req.param("id")));

  app.get(STATUS, (c) => statusPage(c, c.req.param("handle"), c.req.param("id"), "replies"));
  for (const kind of ["reblogs", "favourites", "quotes"] as const) {
    app.get(`${STATUS}/${kind}`, (c) => statusPage(c, c.req.param("handle"), c.req.param("id"), kind));
  }

  app.get(`${STATUS}/embed`, async (c) => {
    const { site, record } = await publicStatus(c, c.req.param("handle"), c.req.param("id"));
    return record === null
      ? missing(c, site)
      : page(
          c,
          <EmbedPage status={presentStatus(record, site.domain, null)} domain={site.domain} />,
          200,
          embedHeaders(site.domain),
        );
  });

  // Mastodon's OEmbedController: the status a local status page's URL names, as JSON.
  app.get("/api/oembed", async (c) => {
    const notFound = () => c.json({ error: "Record not found" }, 404);
    const url = httpUrl(c.req.query("url"));
    const named = url === null ? null : /^\/(@[^/@]+)\/([0-9]{1,19})$/.exec(url.pathname);
    const [, handle, id] = named ?? [];
    if (url === null || handle === undefined || id === undefined || (c.req.query("format") ?? "json") !== "json") {
      return notFound();
    }
    const { site, record } = await publicStatus(c, handle, id);
    if (record === null || url.protocol !== "https:" || url.host !== site.domain) {
      return notFound();
    }
    const status = presentStatus(record, site.domain, null);
    const author = status.account.display_name || status.account.username;
    return c.json({
      type: "rich",
      version: "1.0",
      title: `New status by ${author}`,
      author_name: author,
      author_url: status.account.url,
      provider_name: site.domain,
      provider_url: `https://${site.domain}/`,
      cache_age: 86400,
      html: embedHtml(status, site.domain),
      width: dimension(c.req.query("maxwidth")) ?? OEMBED_WIDTH,
      height: dimension(c.req.query("maxheight")),
    });
  });
}

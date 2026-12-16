import type { Context, Hono } from "hono";

import { coreStore } from "../db/core-store";
import { stateOf } from "../mastodon/http";
import { presentAccount, presentFeaturedTags } from "../mastodon/presenters";
import { isHashtagName, normalizeTag } from "../mastodon/text";
import { PUBLIC_HEADERS } from "../web/headers";
import { FeaturedPage } from "../web/pages/featured";
import { FollowsPage } from "../web/pages/follows";
import { ProfilePage } from "../web/pages/profile";
import { TagPage } from "../web/pages/tag";
import type { FollowDirection, ProfileTab } from "../web/types";
import { page, type Web } from "./context";
import {
  cursorBounds,
  mastodonShell,
  missing,
  ownerOf,
  PAGE_SIZE,
  pageCursor,
  pagingOf,
  publicFeed,
  scriptedPage,
  siteFor,
} from "./public-pages";
import { registerStatusPages } from "./public-status";

// The public profile and hashtag pages (docs/web-pages.md): profiles' tabs, the follow lists and /tags/:name.

const HANDLE = "/:handle{@[^/]+}";

async function profile(c: Context<Web>, handle: string, tab: ProfileTab) {
  const { site, account } = await ownerOf(c, handle);
  if (account === null || (tab.kind === "tagged" && !isHashtagName(tab.tag))) {
    return missing(c, site);
  }
  const cursor = pageCursor(c);
  const scope = { kind: "account", accountId: account.id, tagged: tab.kind === "tagged" ? tab.tag : null } as const;
  const only = { excludeReplies: tab.kind === "posts", onlyMedia: tab.kind === "media" };
  const feed = await publicFeed(c, site, scope, cursor, only);
  const pinned =
    tab.kind === "posts" && cursor === null
      ? await publicFeed(c, site, { kind: "pinned", accountId: account.id }, null)
      : null;
  return scriptedPage(
    c,
    site,
    <ProfilePage
      account={presentAccount(account, site.domain)}
      tab={tab}
      pins={pinned?.statuses ?? []}
      statuses={feed.statuses}
      parents={{ ...pinned?.parents, ...feed.parents }}
      cursor={cursor}
      paging={feed.paging}
      site={site}
      actorUri={account.uri}
      shell={mastodonShell(c.req.url)}
    />,
  );
}

// An account that hides its lists shows neither, to anyone.
async function follows(c: Context<Web>, handle: string, direction: FollowDirection) {
  const { site, account } = await ownerOf(c, handle);
  if (account === null) {
    return missing(c, site);
  }
  const cursor = pageCursor(c);
  const hidden = account.hide_collections === 1;
  const { accounts, more } = hidden
    ? { accounts: [], more: false }
    : await coreStore(c.env).followList({
        accountId: account.id,
        list: direction,
        ...cursorBounds(cursor),
        sinceId: null,
        limit: PAGE_SIZE,
      });
  return page(
    c,
    <FollowsPage
      account={presentAccount(account, site.domain)}
      direction={direction}
      hidden={hidden}
      accounts={accounts.map((member) => presentAccount(member, site.domain))}
      cursor={cursor}
      paging={pagingOf(
        accounts.map((member) => member.id),
        more,
      )}
      site={site}
    />,
    200,
    PUBLIC_HEADERS,
  );
}

export function registerPublicPages(app: Hono<Web>): void {
  app.get(HANDLE, (c) => profile(c, c.req.param("handle"), { kind: "posts" }));
  app.get(`${HANDLE}/with_replies`, (c) => profile(c, c.req.param("handle"), { kind: "with_replies" }));
  app.get(`${HANDLE}/media`, (c) => profile(c, c.req.param("handle"), { kind: "media" }));
  app.get(`${HANDLE}/tagged/:tag`, (c) =>
    profile(c, c.req.param("handle"), { kind: "tagged", tag: normalizeTag(c.req.param("tag")) }),
  );
  app.get(`${HANDLE}/followers`, (c) => follows(c, c.req.param("handle"), "followers"));
  app.get(`${HANDLE}/following`, (c) => follows(c, c.req.param("handle"), "following"));

  // The hashtags the profile's owner features and the accounts it endorses.
  app.get(`${HANDLE}/featured`, async (c) => {
    const { site, account } = await ownerOf(c, c.req.param("handle"));
    if (account === null) {
      return missing(c, site);
    }
    const cursor = pageCursor(c);
    const [{ accounts, more }, state] = await Promise.all([
      coreStore(c.env).followList({
        accountId: account.id,
        list: "endorsements",
        ...cursorBounds(cursor),
        sinceId: null,
        limit: PAGE_SIZE,
      }),
      stateOf(c.env, account.id, true),
    ]);
    return page(
      c,
      <FeaturedPage
        account={presentAccount(account, site.domain)}
        tags={presentFeaturedTags(state, account.username, site.domain)}
        accounts={accounts.map((endorsed) => presentAccount(endorsed, site.domain))}
        cursor={cursor}
        paging={pagingOf(
          accounts.map((endorsed) => endorsed.id),
          more,
        )}
        site={site}
        shell={mastodonShell(c.req.url)}
      />,
      200,
      PUBLIC_HEADERS,
    );
  });

  registerStatusPages(app);

  app.get("/tags/:name", async (c) => {
    const site = await siteFor(c);
    const tag = normalizeTag(c.req.param("name"));
    if (!isHashtagName(tag)) {
      return missing(c, site);
    }
    const cursor = pageCursor(c);
    const feed = await publicFeed(c, site, { kind: "tag", tag }, cursor);
    return scriptedPage(
      c,
      site,
      <TagPage
        tag={tag}
        statuses={feed.statuses}
        parents={feed.parents}
        cursor={cursor}
        paging={feed.paging}
        site={site}
      />,
    );
  });

  // Any other path under a profile or a hashtag is a 404 with the site's chrome.
  app.get("/:path{@.+}", async (c) => missing(c, await siteFor(c)));
  app.get("/tags/*", async (c) => missing(c, await siteFor(c)));
}

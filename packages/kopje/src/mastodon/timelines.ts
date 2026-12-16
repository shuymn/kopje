import type { Context, Hono } from "hono";

import type { TimelineQuery, TimelineScope } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, flag, hostOf, linkHeader, notFoundJson, pageBounds, viewerFor } from "./http";
import { presentStatus } from "./presenters";
import { normalizeTag } from "./text";

// The timelines and the lists of favourites, bookmarks and pins: newest first, paged by max_id, since_id and min_id, with the next and
// previous pages in Link.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;

type Filters = Pick<TimelineQuery, "origin" | "excludeReplies" | "excludeReblogs">;

function originOf(c: Context<Api>): Filters["origin"] {
  if (flag(c.req.query("local"))) {
    return "local";
  }
  return flag(c.req.query("remote")) ? "remote" : null;
}

async function timeline(c: Context<Api>, scope: TimelineScope, viewerId: string | null, filters: Partial<Filters>) {
  const { statuses, newest, oldest } = await coreStore(c.env).timeline({
    scope,
    viewerId,
    origin: filters.origin ?? null,
    excludeReplies: filters.excludeReplies ?? false,
    excludeReblogs: filters.excludeReblogs ?? false,
    onlyMedia: flag(c.req.query("only_media")),
    ...pageBounds(c, DEFAULT_LIMIT, MAX_LIMIT),
  });
  if (newest !== null && oldest !== null) {
    c.header("link", linkHeader(c, newest, oldest));
  }
  return c.json(statuses.map((status) => presentStatus(status, hostOf(c), viewerId)));
}

export function registerTimelineRoutes(api: Hono<Api>): void {
  api.get("/api/v1/timelines/home", async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    return timeline(c, { kind: "home", accountId: account.id }, account.id, {
      excludeReplies: flag(c.req.query("exclude_replies")),
      excludeReblogs: flag(c.req.query("exclude_reblogs")),
    });
  });

  api.get("/api/v1/favourites", async (c) => {
    const account = await accountFor(c, "read:favourites");
    return account instanceof Response
      ? account
      : timeline(c, { kind: "favourites", accountId: account.id }, account.id, {});
  });

  api.get("/api/v1/bookmarks", async (c) => {
    const account = await accountFor(c, "read:bookmarks");
    return account instanceof Response
      ? account
      : timeline(c, { kind: "bookmarks", accountId: account.id }, account.id, {});
  });

  api.get("/api/v1/timelines/public", async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    return viewer instanceof Response
      ? viewer
      : timeline(c, { kind: "public" }, viewer?.id ?? null, { origin: originOf(c) });
  });

  api.get("/api/v1/timelines/tag/:hashtag", async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    const scope: TimelineScope = { kind: "tag", tag: normalizeTag(c.req.param("hashtag")) };
    return viewer instanceof Response ? viewer : timeline(c, scope, viewer?.id ?? null, { origin: originOf(c) });
  });

  api.get("/api/v1/accounts/:id{[0-9]+}/statuses", async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    if (viewer instanceof Response) {
      return viewer;
    }
    const account = await coreStore(c.env).account("id", c.req.param("id"));
    if (account === null) {
      return notFoundJson(c);
    }
    if (flag(c.req.query("pinned"))) {
      return timeline(c, { kind: "pinned", accountId: account.id }, viewer?.id ?? null, {});
    }
    const tagged = c.req.query("tagged");
    return timeline(
      c,
      { kind: "account", accountId: account.id, tagged: tagged === undefined ? null : normalizeTag(tagged) },
      viewer?.id ?? null,
      {
        excludeReplies: flag(c.req.query("exclude_replies")),
        excludeReblogs: flag(c.req.query("exclude_reblogs")),
      },
    );
  });
}

import type { Context, Hono } from "hono";

import { cursorId, type TimelineQuery, type TimelineScope } from "../core/timeline";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, flag, hostOf, notFoundJson, viewerFor } from "./http";
import { presentStatus } from "./presenters";
import { normalizeTag } from "./text";

// The timelines: newest first, paged by max_id, since_id and min_id, with the next and previous pages in Link.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const CURSORS = ["max_id", "since_id", "min_id"];

type Filters = Pick<TimelineQuery, "origin" | "excludeReplies" | "excludeReblogs">;

function limitOf(value: string | undefined): number {
  const limit = Number.parseInt(value ?? "", 10);
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT;
}

function originOf(c: Context<Api>): Filters["origin"] {
  if (flag(c.req.query("local"))) {
    return "local";
  }
  return flag(c.req.query("remote")) ? "remote" : null;
}

// RFC 8288: the request's own URL with its cursor replaced.
function linkHeader(c: Context<Api>, newest: string, oldest: string): string {
  const link = (name: string, id: string, rel: string) => {
    const url = new URL(c.req.url);
    for (const cursor of CURSORS) {
      url.searchParams.delete(cursor);
    }
    url.searchParams.set(name, id);
    return `<${url.href}>; rel="${rel}"`;
  };
  return `${link("max_id", oldest, "next")}, ${link("min_id", newest, "prev")}`;
}

// No status has media until attachments exist (M3a), so only_media answers an empty page.
async function timeline(c: Context<Api>, scope: TimelineScope, viewerId: string | null, filters: Partial<Filters>) {
  if (flag(c.req.query("only_media"))) {
    return c.json([]);
  }
  const { statuses } = await coreStore(c.env).timeline({
    scope,
    viewerId,
    origin: filters.origin ?? null,
    excludeReplies: filters.excludeReplies ?? false,
    excludeReblogs: filters.excludeReblogs ?? false,
    maxId: cursorId(c.req.query("max_id")),
    sinceId: cursorId(c.req.query("since_id")),
    minId: cursorId(c.req.query("min_id")),
    limit: limitOf(c.req.query("limit")),
  });
  const newest = statuses[0];
  const oldest = statuses.at(-1);
  if (newest !== undefined && oldest !== undefined) {
    c.header("link", linkHeader(c, newest.id, oldest.id));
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
    // Pinned statuses arrive in M3a.
    if (flag(c.req.query("pinned"))) {
      return c.json([]);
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

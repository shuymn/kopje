import type { Context, Hono } from "hono";

import { type AccountState, MARKER_TIMELINES, type MarkerTimeline, namesTag } from "../core/account-state";
import type { FilterContext } from "../core/filters";
import { cursorId, type TimelineQuery, type TimelineScope } from "../core/timeline";
import { coreStore } from "../db/core-store";
import {
  accountFor,
  type Api,
  flag,
  formFields,
  hostOf,
  invalidJson,
  linkHeader,
  notFoundJson,
  pageBounds,
  pageOf,
  stateOf,
  viewerFor,
} from "./http";
import { ownedLists } from "./lists";
import { presentTag } from "./presenters";
import { screenedStatus, screenFor } from "./screening";
import { isHashtagName, normalizeTag } from "./text";

// The timelines and the lists of favourites, bookmarks and pins: newest first, paged by max_id, since_id and min_id,
// with the next and previous pages in Link. `context` is the one the viewer's filters apply in. With them, what
// the token's account keeps about its timelines: the hashtags it follows, whose public statuses its home timeline
// lists, and how far it read.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
const FOLLOWED_TAG_LIMITS = [100, 200] as const;

type Filters = Pick<TimelineQuery, "origin" | "excludeReplies" | "excludeReblogs">;

function originOf(c: Context<Api>): Filters["origin"] {
  if (flag(c.req.query("local"))) {
    return "local";
  }
  return flag(c.req.query("remote")) ? "remote" : null;
}

export async function timeline(
  c: Context<Api>,
  scope: TimelineScope,
  viewerId: string | null,
  context: FilterContext | null,
  filters: Partial<Filters> = {},
) {
  const query: TimelineQuery = {
    scope,
    viewerId,
    origin: filters.origin ?? null,
    excludeReplies: filters.excludeReplies ?? false,
    excludeReblogs: filters.excludeReblogs ?? false,
    onlyMedia: flag(c.req.query("only_media")),
    ...pageBounds(c, DEFAULT_LIMIT, MAX_LIMIT),
  };
  const [page, screen] = await Promise.all([coreStore(c.env).timeline(query), screenFor(c.env, viewerId, context)]);
  if (page.newest !== null && page.oldest !== null) {
    c.header("link", linkHeader(c, page.newest, page.oldest));
  }
  return c.json(page.statuses.flatMap((status) => screenedStatus(status, hostOf(c), screen) ?? []));
}

async function followTag(c: Context<Api>, kind: "follow-tag" | "unfollow-tag") {
  const account = await accountFor(c, "write:follows");
  if (account instanceof Response) {
    return account;
  }
  const name = normalizeTag(c.req.param("name") ?? "");
  if (!isHashtagName(name)) {
    return invalidJson(c, "Name is not a valid hashtag");
  }
  const state = await coreStore(c.env).accountState({ kind, accountId: account.id, name });
  return typeof state === "string"
    ? invalidJson(c, "You have reached the maximum number of followed hashtags")
    : c.json(presentTag(name, hostOf(c), kind === "follow-tag"));
}

function registerTagRoutes(api: Hono<Api>): void {
  api.get("/api/v1/tags/:name", async (c) => {
    const viewer = await viewerFor(c, ["read:statuses", "read:follows"]);
    if (viewer instanceof Response) {
      return viewer;
    }
    const name = normalizeTag(c.req.param("name"));
    if (!isHashtagName(name)) {
      return notFoundJson(c);
    }
    const following = viewer === null ? undefined : namesTag((await stateOf(c.env, viewer.id)).followedTags, name);
    return c.json(presentTag(name, hostOf(c), following));
  });
  api.post("/api/v1/tags/:name/follow", (c) => followTag(c, "follow-tag"));
  api.post("/api/v1/tags/:name/unfollow", (c) => followTag(c, "unfollow-tag"));

  api.get("/api/v1/followed_tags", async (c) => {
    const account = await accountFor(c, "read:follows");
    if (account instanceof Response) {
      return account;
    }
    const { followedTags } = await stateOf(c.env, account.id);
    const page = pageOf(followedTags, pageBounds(c, ...FOLLOWED_TAG_LIMITS));
    const newest = page[0];
    const oldest = page.at(-1);
    if (newest !== undefined && oldest !== undefined) {
      c.header("link", linkHeader(c, newest.id, oldest.id));
    }
    return c.json(page.map((tag) => presentTag(tag.name, hostOf(c), true)));
  });
}

function pickedMarkers(markers: AccountState["markers"], timelines: readonly string[]) {
  return Object.fromEntries(
    MARKER_TIMELINES.flatMap((timeline) => {
      const marker = markers[timeline];
      return marker !== undefined && timelines.includes(timeline) ? [[timeline, marker]] : [];
    }),
  );
}

function registerMarkerRoutes(api: Hono<Api>): void {
  api.get("/api/v1/markers", async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    const timelines = [...(c.req.queries("timeline[]") ?? []), ...(c.req.queries("timeline") ?? [])];
    return c.json(pickedMarkers((await stateOf(c.env, account.id)).markers, timelines));
  });

  api.post("/api/v1/markers", async (c) => {
    const account = await accountFor(c, "write:statuses");
    if (account instanceof Response) {
      return account;
    }
    const form = await formFields(c);
    const lastRead: Partial<Record<MarkerTimeline, string>> = {};
    for (const timeline of MARKER_TIMELINES) {
      const id = form[`${timeline}[last_read_id]`];
      if (id !== undefined && cursorId(id) !== null) {
        lastRead[timeline] = id;
      }
    }
    const state = await coreStore(c.env).accountState({ kind: "markers", accountId: account.id, lastRead });
    return typeof state === "string" ? notFoundJson(c) : c.json(pickedMarkers(state.markers, Object.keys(lastRead)));
  });
}

export function registerTimelineRoutes(api: Hono<Api>): void {
  registerTagRoutes(api);
  registerMarkerRoutes(api);

  api.get("/api/v1/timelines/home", async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    return timeline(c, { kind: "home", accountId: account.id }, account.id, "home", {
      excludeReplies: flag(c.req.query("exclude_replies")),
      excludeReblogs: flag(c.req.query("exclude_reblogs")),
    });
  });

  api.get("/api/v1/timelines/list/:list_id{[0-9]+}", async (c) => {
    const account = await accountFor(c, ["read:lists", "read:statuses"]);
    if (account instanceof Response) {
      return account;
    }
    const listId = c.req.param("list_id");
    const [list] = await ownedLists(c.env, account.id, listId);
    return list === undefined
      ? notFoundJson(c)
      : timeline(c, { kind: "list", accountId: account.id, listId }, account.id, "home");
  });

  api.get("/api/v1/favourites", async (c) => {
    const account = await accountFor(c, "read:favourites");
    return account instanceof Response
      ? account
      : timeline(c, { kind: "favourites", accountId: account.id }, account.id, null);
  });

  api.get("/api/v1/bookmarks", async (c) => {
    const account = await accountFor(c, "read:bookmarks");
    return account instanceof Response
      ? account
      : timeline(c, { kind: "bookmarks", accountId: account.id }, account.id, null);
  });

  api.get("/api/v1/timelines/public", async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    return viewer instanceof Response
      ? viewer
      : timeline(c, { kind: "public" }, viewer?.id ?? null, "public", { origin: originOf(c) });
  });

  api.get("/api/v1/timelines/tag/:hashtag", async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    const scope: TimelineScope = { kind: "tag", tag: normalizeTag(c.req.param("hashtag")) };
    return viewer instanceof Response
      ? viewer
      : timeline(c, scope, viewer?.id ?? null, "public", { origin: originOf(c) });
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
      return timeline(c, { kind: "pinned", accountId: account.id }, viewer?.id ?? null, "account");
    }
    const tagged = c.req.query("tagged");
    return timeline(
      c,
      { kind: "account", accountId: account.id, tagged: tagged === undefined ? null : normalizeTag(tagged) },
      viewer?.id ?? null,
      "account",
      {
        excludeReplies: flag(c.req.query("exclude_replies")),
        excludeReblogs: flag(c.req.query("exclude_reblogs")),
      },
    );
  });
}

import { changeFilters, type FilterChange, type FilterRefusal, type StoredFilter } from "./filters";
import { normalizeTag } from "./stored";

// What a local account keeps for itself in local_credentials: the hashtags it follows and features, its filters, its
// markers and its preferences, as CoreStore answers and changes them. Pure.

export const MAX_FOLLOWED_TAGS = 500;
export const MAX_FEATURED_TAGS = 10;

// A followed hashtag's name is the one status_tags indexes; a featured one's is as its account wrote it.
export type StoredTag = { id: string; name: string };

export const MARKER_TIMELINES = ["home", "notifications"] as const;
export type MarkerTimeline = (typeof MARKER_TIMELINES)[number];

// Mastodon's Marker entity as it is served.
export type Marker = { last_read_id: string; version: number; updated_at: string };

// How the account's own public and unlisted statuses use hashtags: each featured one's count and latest time under
// the name status_tags indexes, and the names its latest statuses carry, most recent first.
export type TagUse = {
  featured: Record<string, { statuses: number; lastStatusAt: number | null }>;
  recent: string[];
};

// `tagUse` is null unless the action asked for it.
export type AccountState = {
  followedTags: StoredTag[];
  featuredTags: StoredTag[];
  filters: StoredFilter[];
  markers: Partial<Record<MarkerTimeline, Marker>>;
  preferences: Record<string, string | number | boolean | null>;
  tagUse: TagUse | null;
};

export const EMPTY_STATE: AccountState = {
  followedTags: [],
  featuredTags: [],
  filters: [],
  markers: {},
  preferences: {},
  tagUse: null,
};

export type StateChange =
  | { kind: "follow-tag" | "unfollow-tag" | "feature-tag"; name: string }
  | { kind: "unfeature-tag"; id: string }
  | { kind: "filters"; change: FilterChange }
  | { kind: "markers"; lastRead: Partial<Record<MarkerTimeline, string>> };

export type StateAction = { accountId: string } & ({ kind: "read"; tagUse: boolean } | StateChange);

// "missing" for what the account does not keep (or an account that is not local), "limit" past the most it keeps.
export type StateRefusal = FilterRefusal;

export function namesTag(tags: readonly StoredTag[], name: string): boolean {
  return tags.some((tag) => normalizeTag(tag.name) === normalizeTag(name));
}

function withTag(tags: StoredTag[], name: string, limit: number, nextId: () => string): StoredTag[] | StateRefusal {
  if (namesTag(tags, name)) {
    return tags;
  }
  return tags.length >= limit ? "limit" : [...tags, { id: nextId(), name }];
}

export function changeState(
  state: AccountState,
  change: StateChange,
  nextId: () => string,
  at: number,
): AccountState | StateRefusal {
  switch (change.kind) {
    case "follow-tag": {
      const followedTags = withTag(state.followedTags, change.name, MAX_FOLLOWED_TAGS, nextId);
      return typeof followedTags === "string" ? followedTags : { ...state, followedTags };
    }
    case "unfollow-tag":
      return { ...state, followedTags: state.followedTags.filter((tag) => !namesTag([tag], change.name)) };
    case "feature-tag": {
      const featuredTags = withTag(state.featuredTags, change.name, MAX_FEATURED_TAGS, nextId);
      return typeof featuredTags === "string" ? featuredTags : { ...state, featuredTags };
    }
    case "unfeature-tag": {
      const featuredTags = state.featuredTags.filter((tag) => tag.id !== change.id);
      return featuredTags.length === state.featuredTags.length ? "missing" : { ...state, featuredTags };
    }
    case "filters": {
      const filters = changeFilters(state.filters, change.change, nextId);
      return typeof filters === "string" ? filters : { ...state, filters };
    }
    case "markers": {
      const markers = { ...state.markers };
      for (const timeline of MARKER_TIMELINES) {
        const lastReadId = change.lastRead[timeline];
        if (lastReadId !== undefined) {
          const version = (markers[timeline]?.version ?? -1) + 1;
          markers[timeline] = { last_read_id: lastReadId, version, updated_at: new Date(at).toISOString() };
        }
      }
      return { ...state, markers };
    }
  }
}

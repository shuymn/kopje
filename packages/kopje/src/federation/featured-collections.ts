import {
  type FeaturedCollectionInput,
  type FeaturedItemInput,
  MAX_REMOTE_ITEMS,
} from "../domain/remote-featured-collections";
import { railsBoolean } from "../platform/rails-boolean";
import { COLLECTION_TOTAL_ITEMS_MAX } from "../platform/stored-bounds";
import { isObject } from "./json-shapes";
import { htmlLink } from "./remote-actor";
import { idOf } from "./remote-status";

// An embedded FEP-7aa9 FeaturedCollection or FeaturedItem as Mastodon 4.7.5's ProcessFeaturedCollectionService and
// ProcessFeaturedItemService read one. The Store checks every rule again (domain/remote-featured-collections.ts).

// ProcessFeaturedCollectionService#url: url_to_href(url, 'text/html') when it is an http(s) URL.
function urlOf(value: unknown): string | null {
  const list = isObject(value) ? [value] : value;
  const chosen = Array.isArray(list) ? (typeof list[0] === "string" ? list[0] : htmlLink(list)) : list;
  const href = isObject(chosen) ? chosen.href : chosen;
  return typeof href === "string" && (href.startsWith("http://") || href.startsWith("https://")) ? href : null;
}

// The first value of an object's members, and its first key, as Ruby's Hash#values.first and #keys.first.
function firstEntry(value: unknown): [string, unknown] | undefined {
  return isObject(value) ? Object.entries(value)[0] : undefined;
}

// `totalItems || 0`; a value the column cannot hold refuses the collection, as Collection's numericality validation.
function totalItemsOf(value: unknown): number | null {
  if (value === undefined || value === null || value === false) {
    return 0;
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= COLLECTION_TOTAL_ITEMS_MAX
    ? value
    : null;
}

// null for an item given only as a URI (ProcessFeaturedItemService would fetch it).
export function featuredItemOf(value: unknown): FeaturedItemInput | null {
  if (!isObject(value) || typeof value.id !== "string") {
    return null;
  }
  const object = idOf(value.featuredObject);
  return object === null
    ? null
    : {
        id: value.id,
        object,
        authorization: idOf(value.featureAuthorization),
        published: typeof value.published === "string" ? value.published : null,
      };
}

// Its type is not compared, as ProcessFeaturedCollectionService does not compare it. `truncated` is told before the
// cut, so the Store can tell an omission from an entry past it.
export function featuredCollectionOf(value: unknown): FeaturedCollectionInput | null {
  if (!isObject(value) || typeof value.id !== "string") {
    return null;
  }
  const summaryMap = firstEntry(value.summaryMap);
  const summary =
    typeof summaryMap?.[1] === "string" ? summaryMap[1] : typeof value.summary === "string" ? value.summary : "";
  const topic = isObject(value.topic) && typeof value.topic.name === "string" ? value.topic.name : null;
  const ordered = Array.isArray(value.orderedItems) ? value.orderedItems : [];
  return {
    id: value.id,
    attributedTo: typeof value.attributedTo === "string" ? value.attributedTo : null,
    name: typeof value.name === "string" ? value.name : null,
    summary,
    language: summaryMap?.[0] ?? null,
    sensitive: railsBoolean(value.sensitive),
    discoverable: railsBoolean(value.discoverable),
    totalItems: totalItemsOf(value.totalItems),
    topic,
    url: urlOf(value.url),
    items: ordered.slice(0, MAX_REMOTE_ITEMS).map(featuredItemOf),
    truncated: ordered.length > MAX_REMOTE_ITEMS,
  };
}

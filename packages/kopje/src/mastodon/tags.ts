import type { FeatureResult } from "../domain/featured-tags";
import type { TagResult } from "../domain/tags";
import { railsBlank } from "../platform/rails-blank";
import {
  type ApiContext,
  type ApiHandler,
  authorized,
  credential,
  judged,
  optionalTokenCredential,
  present,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { mastodonError, recordNotFound, validationFailed } from "./errors";
import { pageQuery, pageResponse } from "./pagination";

// Mastodon 4.5's hashtag and featured-hashtag controllers; the Store does the work (domain/tags.ts,
// domain/featured-tags.ts). A name that is not a hashtag answers 404, as Mastodon's.

export const getTag: ApiHandler = async (c, deps) => {
  const name = c.req.param("id") ?? "";
  const credential = optionalTokenCredential(c, deps);
  const tag = authorized(
    await storeCall(c, deps, (s, b) => s.tag(b, { credential, name, now: deps.now(), present: present(c) })),
  );
  return tag === null ? recordNotFound() : c.json(tag);
};

function tagResponse(c: ApiContext, result: TagResult | FeatureResult): Response {
  switch (result.status) {
    case "ok":
      return c.json(result.value);
    case "not_found":
      return recordNotFound();
    case "invalid":
      return validationFailed(result.errors);
  }
}

type TagWrite = "followTag" | "unfollowTag" | "featureTag" | "unfeatureTag";

function tagWrite(operation: TagWrite): ApiHandler {
  return async (c, deps) => {
    const input = {
      credential: userCredential(c, deps),
      name: c.req.param("id") ?? "",
      now: deps.now(),
      present: present(c),
    };
    return tagResponse(c, authorized(await storeCall(c, deps, (s, b) => s[operation](b, input))));
  };
}

export const followTag = tagWrite("followTag");
export const unfollowTag = tagWrite("unfollowTag");
export const featureTag = tagWrite("featureTag");
export const unfeatureTag = tagWrite("unfeatureTag");

// FollowedTagsController::TAGS_LIMIT.
export const followedTags: ApiHandler = withParams(async (c, deps, p) => {
  const page = pageQuery(p, 100, 200);
  const input = { credential: userCredential(c, deps), page, present: present(c) };
  return pageResponse(c, authorized(await storeCall(c, deps, (s, b) => s.followedTags(b, input))), page.limit);
});

export const featuredTags: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), present: present(c) };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.listFeaturedTags(b, input))));
};

export const featuredTagSuggestions: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), present: present(c) };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.featuredTagSuggestions(b, input))));
};

export const createFeaturedTag: ApiHandler = withParams(async (c, deps, p) => {
  // params.require(:name): absent or blank is 400.
  const name = p.get("name");
  if (name === undefined || railsBlank(name)) {
    const value = credential(c, deps);
    const viewer = authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, value)));
    if (viewer.accountId === null) {
      authorized({ status: "user_required" });
    }
    return mastodonError(400, "param is missing or the value is empty: name");
  }
  const input = { credential: userCredential(c, deps), name, now: deps.now(), present: present(c) };
  return tagResponse(c, authorized(await storeCall(c, deps, (s, b) => s.createFeaturedTag(b, input))));
});

export const deleteFeaturedTag: ApiHandler = async (c, deps) => {
  const input = {
    credential: userCredential(c, deps),
    id: c.req.param("id") ?? "",
    now: deps.now(),
  };
  const deleted = authorized(await storeCall(c, deps, (s, b) => s.deleteFeaturedTag(b, input)));
  return deleted ? c.json({}) : recordNotFound();
};

export const accountFeaturedTags: ApiHandler = async (c, deps) => {
  const id = c.req.param("id") ?? "";
  const credential = optionalTokenCredential(c, deps);
  const tags = judged(
    c,
    await storeCall(c, deps, (s, b) => s.accountFeaturedTags(b, { id, present: present(c), credential })),
  ).value;
  return tags === null ? recordNotFound() : c.json(tags);
};

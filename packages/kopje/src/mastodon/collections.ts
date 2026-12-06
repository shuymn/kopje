import type { CollectionFields, CollectionResult } from "../domain/collections";
import {
  type ApiContext,
  type ApiHandler,
  authorized,
  optionalCredential,
  present,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { fullMessage, mastodonError, recordNotFound, validationDetails, validationFailed } from "./errors";
import { linkHeader, pageQuery } from "./pagination";
import { limitParam, linkCarriesLimit, offsetParam, type Params, parseBoolean } from "./params";

// Collections (Mastodon 5.0.0's Api::V1::CollectionsController, CollectionItemsController and InCollectionsController,
// served under /api/v1); the Store does the work (domain/collections.ts).

// CollectionsController's limits, and InCollectionsController's (limit_param(40) with 80 as every list's maximum).
const COLLECTIONS_LIMIT = 40;
const COLLECTIONS_MAX_LIMIT = 100;
const IN_COLLECTIONS_MAX_LIMIT = 80;

const NOT_ALLOWED = "This action is not allowed";

function forbidden(): Response {
  return mastodonError(403, NOT_ALLOWED);
}

// collection_creation_params and collection_update_params: JSON null and a boolean sent blank are nil.
function collectionFields(p: Params): CollectionFields {
  const text = (name: string) => (p.sentNull(name) ? null : p.get(name));
  const flag = (name: string) => {
    const value = p.get(name);
    return value === undefined ? undefined : (parseBoolean(value) ?? null);
  };
  return {
    name: text("name"),
    description: text("description"),
    language: text("language"),
    sensitive: flag("sensitive"),
    discoverable: flag("discoverable"),
    tagName: text("tag_name"),
  };
}

// The collections routes answer a validation error nested in error (their rescue_from), the 404 and 403 as the API's
// base handlers do.
function collectionResponse(c: ApiContext, result: CollectionResult): Response {
  switch (result.status) {
    case "ok":
      return c.json({ collection: result.collection });
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return forbidden();
    case "invalid":
      return validationDetails(result.problems, "nested");
  }
}

function emptyResponse(result: "ok" | "not_found" | "forbidden"): Response {
  switch (result) {
    case "ok":
      return new Response(null, { status: 200 });
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return forbidden();
  }
}

// CollectionsController#next_path and #prev_path, at the /api/v1 route whatever the prefix; Kopje steps by the page's
// limit (docs/mastodon-deviations.md, "Collections").
function offsetLinks(c: ApiContext, p: Params, route: string, offset: number, limit: number, full: boolean): void {
  if (limit === 0) {
    return;
  }
  const url = (at: number) => {
    const target = new URL(route, c.req.url);
    if (linkCarriesLimit(p)) {
      target.searchParams.set("limit", String(limit));
    }
    target.searchParams.set("offset", String(at));
    return target.toString();
  };
  const links = [
    ...(full ? [`<${url(offset + limit)}>; rel="next"`] : []),
    ...(offset > 0 ? [`<${url(Math.max(offset - limit, 0))}>; rel="prev"`] : []),
  ];
  if (links.length > 0) {
    c.header("Link", links.join(", "));
  }
}

export const accountCollections: ApiHandler = withParams(async (c, deps, p) => {
  const limit = limitParam(p, COLLECTIONS_LIMIT, COLLECTIONS_MAX_LIMIT);
  const offset = Math.min(offsetParam(p), Number.MAX_SAFE_INTEGER);
  const input = {
    credential: optionalCredential(c, deps),
    now: deps.now(),
    account: c.req.param("id") ?? "",
    offset,
    limit,
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.accountCollections(b, input)));
  if (result === null) {
    return recordNotFound();
  }
  offsetLinks(c, p, `/api/v1/accounts/${result.owner}/collections`, offset, limit, result.full);
  return c.json({ collections: result.collections });
});

// A token is optional, a user is not: 422 without one, after the token is judged.
export const inCollections: ApiHandler = withParams(async (c, deps, p) => {
  const limit = limitParam(p, COLLECTIONS_LIMIT, IN_COLLECTIONS_MAX_LIMIT);
  const input = {
    credential: optionalCredential(c, deps),
    now: deps.now(),
    account: c.req.param("id") ?? "",
    page: { ...pageQuery(p), limit },
    offset: offsetParam(p),
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.inCollections(b, input)));
  switch (result.status) {
    case "user_required":
      return authorized<Response>(result);
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return forbidden();
    case "ok": {
      const { page } = result;
      const route = new URL(`/api/v1/accounts/${input.account}/in_collections`, c.req.url);
      if (linkCarriesLimit(p)) {
        route.searchParams.set("limit", String(limit));
      }
      const count = page.cut === true ? limit : page.items.length;
      const link = limit === 0 ? undefined : linkHeader(route.toString(), { ...page, count }, limit);
      if (link !== undefined) {
        c.header("Link", link);
      }
      return c.json({ collections: page.items });
    }
  }
});

export const showCollection: ApiHandler = async (c, deps) => {
  const input = {
    credential: optionalCredential(c, deps),
    now: deps.now(),
    id: c.req.param("id") ?? "",
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.showCollection(b, input)));
  switch (result.status) {
    case "ok":
      return c.json(result.value);
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return forbidden();
  }
};

export const createCollection: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    ...collectionFields(p),
    accountIds: p.getAll("account_ids").filter((id) => id !== ""),
    credential: userCredential(c, deps),
    now: deps.now(),
    present: present(c),
  };
  return collectionResponse(c, authorized(await storeCall(c, deps, (s, b) => s.createCollection(b, input))));
});

export const updateCollection: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    ...collectionFields(p),
    id: c.req.param("id") ?? "",
    credential: userCredential(c, deps),
    now: deps.now(),
    present: present(c),
  };
  return collectionResponse(c, authorized(await storeCall(c, deps, (s, b) => s.updateCollection(b, input))));
});

export const deleteCollection: ApiHandler = async (c, deps) => {
  const input = { id: c.req.param("id") ?? "", credential: userCredential(c, deps), now: deps.now() };
  return emptyResponse(authorized(await storeCall(c, deps, (s, b) => s.deleteCollection(b, input))));
};

// A validation error is the base handler's flat message.
export const addCollectionItem: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    collection: c.req.param("id") ?? "",
    account: p.get("account_id") ?? "",
    credential: userCredential(c, deps),
    now: deps.now(),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.addCollectionItem(b, input)));
  switch (result.status) {
    case "ok":
      return c.json({ collection_item: result.item });
    case "not_found":
      return recordNotFound();
    case "account_missing":
      return mastodonError(422, "`account_id` parameter is missing");
    case "forbidden":
      return forbidden();
    case "invalid":
      return validationFailed(result.problems.map(fullMessage));
  }
});

export const removeCollectionItem: ApiHandler = async (c, deps) => {
  const input = {
    collection: c.req.param("id") ?? "",
    item: c.req.param("item_id") ?? "",
    credential: userCredential(c, deps),
    now: deps.now(),
  };
  return emptyResponse(authorized(await storeCall(c, deps, (s, b) => s.removeCollectionItem(b, input))));
};

// The member's Delete of its authorization is LD-signed here once; the credential is taken anew for each Store call,
// after the signing.
export const revokeCollectionItem: ApiHandler = async (c, deps) => {
  const target = { collection: c.req.param("id") ?? "", item: c.req.param("item_id") ?? "" };
  const prepared = authorized(
    await storeCall(c, deps, (s, b) => s.prepareItemRevoke(b, { ...target, credential: userCredential(c, deps) })),
  );
  if (prepared.refused !== null) {
    return prepared.refused === "unsignable"
      ? mastodonError(503, "This revocation cannot be signed here")
      : emptyResponse(prepared.refused);
  }
  if (prepared.sign !== null && deps.signAsAuthor === undefined) {
    return mastodonError(503, "This revocation cannot be signed here");
  }
  let signed: Record<string, unknown> | null = null;
  if (prepared.sign !== null) {
    try {
      signed = await deps.signAsAuthor!(c.env, prepared.sign);
    } catch {
      return mastodonError(503, "This revocation could not be signed; try again");
    }
  }
  const result = authorized(
    await storeCall(c, deps, (s, b) =>
      s.revokeCollectionItem(b, { ...target, signed, credential: userCredential(c, deps), now: deps.now() }),
    ),
  );
  return result === "unsigned"
    ? mastodonError(503, "This revocation could not be signed; try again")
    : emptyResponse(result);
};

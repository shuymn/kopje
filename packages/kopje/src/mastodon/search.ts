import { mayNameCollection } from "../domain/collections";
import { isUrlQuery } from "../domain/remote-statuses";
import type { SearchType } from "../domain/search";
import { envInMaintenance } from "../platform/config";
import { parseAddress } from "../platform/domain-name";
import { railsBlank } from "../platform/rails-blank";
import { rubyToI } from "../platform/ruby-to-i";
import { StoreUnavailableError, WRITE_REFUSALS } from "../platform/store-errors";
import { rubyStrip } from "../platform/strip";
import {
  type ApiHandler,
  authorized,
  present,
  refuseAfterAuth,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { mastodonError } from "./errors";
import { pageQuery } from "./pagination";
import { limitParam, offsetParam, type Params, parseBoolean } from "./params";

// GET /api/v2/search from local data (domain/search.ts), with Mastodon 4.7.5's limit and offset rules
// (Api::V2::SearchController, search_service.rb). resolve=true fetches a URL or user@domain only after the token is
// verified, never past offset 0 or for a type the lookup cannot answer (docs/mastodon-deviations.md, Search), and puts
// a resolved account first, within the answer budget (RES-3).

// The raw bound of q before it is normalized and split (RES-1). Terms beyond the eighth are ignored (search-text.ts).
const MAX_QUERY_LENGTH = 500;
// Offsets past this are answered with an empty page (RES-3, RES-7).
export const MAX_SEARCH_OFFSET = 10_000;

const TYPES: readonly SearchType[] = ["accounts", "statuses", "hashtags"];

const NOTHING = { accounts: [], statuses: [], hashtags: [], collections: [] };

export type SearchParams = { query: string; offset: number } | { error: Response };

// A q sent as an array or nested answers 400, where Mastodon's search services answer 500 (docs/mastodon-deviations.md,
// "Search").
export function searchParams(p: Params): SearchParams {
  const sent = p.get("q");
  if (sent === undefined && p.sentUnder("q")) {
    return { error: mastodonError(400, "Missing parameter q") };
  }
  const query = sent ?? "";
  if (query.length > MAX_QUERY_LENGTH) {
    return { error: mastodonError(400, `Search query is too long (maximum is ${MAX_QUERY_LENGTH} characters)`) };
  }
  return { query, offset: offsetParam(p) };
}

export const search: ApiHandler = withParams(async (c, deps, p) => {
  // Rails' params.require refuses a blank q (railsBlank) here (the account search answers it with an empty list).
  const q = p.get("q");
  if (q === undefined || railsBlank(q)) {
    return refuseAfterAuth(c, deps, mastodonError(400, "Missing parameter q"));
  }
  if ([p.integer("limit"), p.integer("offset")].some((value) => value !== undefined && rubyToI(value) < 0)) {
    return refuseAfterAuth(c, deps, mastodonError(400, "Pagination values for `offset` and `limit` must be positive"));
  }
  const parsed = searchParams(p);
  if ("error" in parsed) {
    return refuseAfterAuth(c, deps, parsed.error);
  }
  // Mastodon: 20 by default, at most 40, per type. An unknown type finds nothing.
  const limit = limitParam(p, 20, 40);
  const { maxId, minId } = pageQuery(p, 20, 40);
  const type = p.get("type");
  // A blank type (railsBlank) is every type, and then the offset is 0 (search_service.rb:11).
  const anyType = type === undefined || railsBlank(type);
  const types = anyType ? TYPES : TYPES.filter((t) => t === type);
  const collections = anyType || type === "collections";
  const excludeUnreviewed = parseBoolean(p.get("exclude_unreviewed")) === true;
  const offset = anyType ? 0 : parsed.offset;
  // SearchService strips q as Ruby does (rubyStrip) and answers nothing for one then blank, before any resolution.
  const query = rubyStrip(parsed.query);
  const resolve = parseBoolean(p.get("resolve")) ?? false;
  const urlQuery = resolve && isUrlQuery(query);
  const nothing = async () => {
    authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, userCredential(c, deps))));
    return c.json(NOTHING);
  };
  if (limit === 0 || railsBlank(query)) {
    return nothing();
  }
  if (urlQuery) {
    if (offset > 0) {
      return nothing();
    }
    // A local collection URL answers only when R45 shows it (ResolveURLService#process_local_url), with no fetch;
    // decided by the collection's id and the instance's domain, never by this request's host.
    if (mayNameCollection(query)) {
      const input = { credential: userCredential(c, deps), url: query, present: present(c) };
      const local = authorized(await storeCall(c, deps, (s, b) => s.resolvedCollection(b, input)));
      if (local.named) {
        return c.json({ ...NOTHING, collections: collections && local.collection !== null ? [local.collection] : [] });
      }
    }
    if (!types.includes("accounts") && !types.includes("statuses") && !collections) {
      return nothing();
    }
    const looked = await resolveQuery(c, deps, query);
    if (looked !== null) {
      return c.json({
        ...NOTHING,
        accounts: types.includes("accounts") ? looked.accounts : [],
        statuses: types.includes("statuses") ? looked.statuses : [],
        collections: collections ? looked.collections : [],
      });
    }
  }
  if (offset > MAX_SEARCH_OFFSET || types.length === 0) {
    return nothing();
  }
  const address = resolve && !urlQuery && offset === 0 && types.includes("accounts") && parseAddress(query) !== null;
  const resolved = address ? await resolveQuery(c, deps, query) : null;
  const accountId = p.get("account_id");
  const results = await storeCall(c, deps, (s, b) =>
    s.search(b, {
      credential: userCredential(c, deps),
      query,
      types,
      limit,
      offset,
      following: parseBoolean(p.get("following")) ?? false,
      excludeUnreviewed,
      accountId: accountId === undefined || accountId === "" ? undefined : accountId,
      maxId,
      minId,
      localDomain: new URL(c.req.url).host,
      present: present(c),
      resolvedAccountId: resolved?.accounts[0]?.id,
    }),
  );
  return c.json(authorized(results));
});

type Found = { accounts: { id: string }[]; statuses: unknown[]; collections: unknown[] };

// null: nothing was resolved for a reason that is not the query's (maintenance, or the Store refusing writes), so the
// caller answers as a plain search; any other failure is the request's error.
export async function resolveQuery(
  c: Parameters<ApiHandler>[0],
  deps: Parameters<ApiHandler>[1],
  query: string,
): Promise<Found | null> {
  if (envInMaintenance(c.env)) {
    return null;
  }
  const gate = authorized(
    await storeCall(c, deps, (s, b) => s.resolutionGate(b, { credential: userCredential(c, deps), query })),
  );
  if (gate.refused !== null) {
    return null;
  }
  if (deps.resolve === undefined) {
    return { accounts: [], statuses: [], collections: [] };
  }
  try {
    const resolved = await deps.resolve(c.env, query, gate);
    const found = authorized(
      await storeCall(c, deps, (s, b) =>
        s.resolveSearch(b, {
          credential: userCredential(c, deps),
          query,
          resolved,
          now: deps.now(),
          origin: new URL(c.req.url).origin,
          present: present(c),
        }),
      ),
    );
    if (found.jobsPending === true) {
      await deps.requestJobs?.(c.env);
    }
    return found;
  } catch (error) {
    if (error instanceof StoreUnavailableError && WRITE_REFUSALS.has(error.reason)) {
      return null;
    }
    throw error;
  }
}

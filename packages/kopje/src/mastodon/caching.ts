import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

// The headers of every Mastodon API answer: Cache-Control and Vary (WEB-7) and the security headers (WEB-5), written
// from the route's declaration as the answer leaves, whatever produced it. An answer of no route is private with no
// Vary, as Mastodon's catch-all. Mastodon v4.7.5 starts every answer `private, no-store`; cache_if_unauthenticated!
// makes a 2xx public for 15 s and cache_even_if_authenticated! for 5 min (Api::CachingConcern), and
// enforce_cache_control! makes it private again when Vary names Authorization and the request sent one. A deprecated
// route's `Deprecation` is on every answer but AUTH-2's 403, which require_not_suspended! answers first.

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; form-action 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

const ANONYMOUS_CONTROL = "max-age=15, public, stale-while-revalidate=30, stale-if-error=86400";
const LONG_CONTROL = "max-age=300, public, stale-while-revalidate=30, stale-if-error=86400";
const PRIVATE_CONTROL = "private, no-store";

export type Caching = {
  // `everyone` only on a route that never reads a token.
  readonly shared: { readonly control: string; readonly to: "anonymous" | "everyone" } | null;
  readonly vary: string | null;
};

// Api::BaseController: never public, varying by Authorization. The default of every route.
export const PRIVATE: Caching = { shared: null, vary: "Authorization" };
// Never public, varying as the trends controllers' vary_by, which the admin trend lists of links and statuses
// inherit.
export const PRIVATE_BY_LANGUAGE: Caching = { shared: null, vary: "Authorization, Accept-Language" };
// cache_if_unauthenticated!: public for 15 s to a request without Authorization.
export const ANONYMOUS: Caching = { shared: { control: ANONYMOUS_CONTROL, to: "anonymous" }, vary: "Authorization" };
// The same under the trends controllers' `vary_by 'Authorization, Accept-Language'`.
export const ANONYMOUS_BY_LANGUAGE: Caching = {
  shared: { control: ANONYMOUS_CONTROL, to: "anonymous" },
  vary: "Authorization, Accept-Language",
};
// cache_even_if_authenticated! on a route that reads the token: public for 5 min only to a request without
// Authorization (WEB-7).
export const ANONYMOUS_LONG: Caching = { shared: { control: LONG_CONTROL, to: "anonymous" }, vary: "Authorization" };
// cache_even_if_authenticated! under `vary_by ''` on a route that never reads a token (access "public"): public for
// 5 min to every request, with no Vary.
export const EVERYONE: Caching = { shared: { control: LONG_CONTROL, to: "everyone" }, vary: null };

export type ApiHeadersEnv = {
  Variables: { caching: Caching | undefined; deprecation: string | undefined; suspendedAnswer: true | undefined };
};

// An error is never public.
export function cacheHeaders(
  caching: Caching | undefined,
  status: number,
  authorizationSent: boolean,
): { cacheControl: string; vary: string | null } {
  const shared = caching?.shared ?? null;
  const kept = shared !== null && status >= 200 && status < 300 && (shared.to === "everyone" || !authorizationSent);
  return { cacheControl: kept ? shared.control : PRIVATE_CONTROL, vary: caching?.vary ?? null };
}

// Mastodon's deprecate_api (DeprecationConcern): the `Deprecation` of a route deprecated on `date` (YYYY-MM-DD),
// `@` and the seconds of its midnight UTC, as Ruby's Date#to_datetime.to_i reads it. No route Kopje serves has a
// Sunset.
export function deprecationHeader(date: string): string {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time)) {
    throw new Error(`${date} is not a date`);
  }
  return `@${time / 1000}`;
}

export function declareHeaders(caching: Caching, deprecation: string | undefined) {
  return createMiddleware<ApiHeadersEnv>(async (c, next) => {
    c.set("caching", caching);
    c.set("deprecation", deprecation);
    await next();
  });
}

export function markSuspendedAnswer(c: { set: (key: "suspendedAnswer", value: true) => void }): void {
  c.set("suspendedAnswer", true);
}

// The streaming endpoints keep their own headers (MD-8: Mastodon's streaming server, not Rails).
function streamingPath(path: string): boolean {
  return path === "/api/v1/streaming" || path.startsWith("/api/v1/streaming/");
}

export const apiHeaders = createMiddleware<ApiHeadersEnv>(async (c, next) => {
  if (streamingPath(c.req.path)) {
    return next();
  }
  await next();
  // Fetch trims header values, so a header of only whitespace reads as empty, as Rails' present? reads it.
  const authorizationSent = (c.req.header("authorization") ?? "") !== "";
  const { cacheControl, vary } = cacheHeaders(c.get("caching"), c.res.status, authorizationSent);
  const deprecation = c.get("suspendedAnswer") === true ? null : (c.get("deprecation") ?? null);
  const headers = { ...SECURITY_HEADERS, "cache-control": cacheControl, vary, deprecation };
  try {
    writeHeaders(c, headers);
  } catch {
    // A response with immutable headers (Response.redirect, a fetched response) is copied first.
    c.res = new Response(c.res.body, c.res);
    writeHeaders(c, headers);
  }
});

function writeHeaders(c: Context, headers: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) {
      c.res.headers.delete(name);
    } else {
      c.res.headers.set(name, value);
    }
  }
}

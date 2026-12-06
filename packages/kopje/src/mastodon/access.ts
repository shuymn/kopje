import { createMiddleware } from "hono/factory";

import type { RequiredScope } from "../security/scopes";
import { sha256Hex } from "../security/tokens";
import { noteActivitySoon } from "./activity";
import { markSuspendedAnswer } from "./caching";
import { adminForbiddenError, type ApiDeps, type ApiEnv, storeCall, suspendedError } from "./context";
import { invalidTokenError } from "./errors";

// What a route requires of the caller:
//   public    : no token is read: outside /api, whose handlers read their own credentials, and the instance reads where
//               Mastodon reads no user (AUTH-2)
//   anonymous : no token is required; a token sent is read only for its owner's suspension (AUTH-2,
//               require_not_suspended!), and any other token changes nothing, since clients still send stale ones
//   token     : any valid token, app tokens included
//   scope     : a token covering the scope (any one of several) and bound to a user
//   scope, app : an app token reads as anonymous (doorkeeper_authorize! without require_user!)
//   scope, optional : no token reads as anonymous; a token sent must be valid and cover the scope
//                     (authorize_if_got_token!)
//   optional        : the same with no scope
//   scope, admin    : the admin API (VIS-29): no token is answered 403 here, and a token sent passes the admin gate
//                     before its validity and scope are judged, as Admin::PermissionsConcern runs first
export type RouteAccess =
  | "public"
  | "anonymous"
  | "token"
  | { scope: RequiredScope; optional?: true; app?: never; admin?: never }
  | { scope: RequiredScope; app: true; optional?: never; admin?: never }
  | { scope: RequiredScope; admin: true; optional?: never; app?: never }
  | { scope?: never; optional: true; app?: never; admin?: never };

// The one middleware that reads the bearer token and declares the route's scope; the Store validates the token in the
// operation's transaction (domain/auth.ts). On an anonymous route with a token, an answer no operation judged is judged
// here after the handler and replaced by the 403 when the owner is suspended (AUTH-2).
export function requireAccess(access: RouteAccess, deps: Pick<ApiDeps, "build" | "store" | "now" | "activity">) {
  return createMiddleware<ApiEnv>(async (c, next) => {
    if (access === "public") {
      c.set("credential", null);
      return next();
    }
    const token = bearerToken(c.req.header("authorization"));
    if (access === "anonymous") {
      if (token === undefined) {
        c.set("credential", null);
        return next();
      }
      const tokenHash = await sha256Hex(token);
      c.set("credential", { tokenHash, scope: null });
      c.set("ownerJudged", false);
      await next();
      if (!c.get("ownerJudged")) {
        const credential = { tokenHash, scope: null, now: deps.now() };
        const judgment = await storeCall(c, deps, (s, b) => s.checkNotSuspended(b, credential));
        if (judgment.status === "suspended") {
          // Unset first: Hono's setter copies the replaced answer's headers (Cache-Control among them) onto the new.
          c.res = undefined;
          c.res = suspendedError();
          markSuspendedAnswer(c);
        }
      }
      return;
    }
    const admin = typeof access === "object" && access.admin === true;
    if (token === undefined) {
      if (admin) {
        return adminForbiddenError();
      }
      if (typeof access === "object" && access.optional === true) {
        c.set("credential", null);
        return next();
      }
      return invalidTokenError();
    }
    const tokenHash = await sha256Hex(token);
    const scope = access === "token" ? null : (access.scope ?? null);
    c.set("credential", admin ? { tokenHash, scope, admin } : { tokenHash, scope });
    await next();
    if (c.res.status < 400) {
      noteActivitySoon(c, deps, tokenHash);
    }
  });
}

export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
}

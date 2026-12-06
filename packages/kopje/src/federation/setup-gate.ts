import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

import { offDomain } from "../platform/instance-host";
import { callStore, type StoreResolver } from "../platform/store-client";

// WEB-6. Until /setup fixes the domain these answer 503, so nothing is published under a provisional host.
export const FEDERATION_PATHS = [
  "/.well-known/webfinger",
  "/.well-known/host-meta",
  "/.well-known/nodeinfo",
  "/nodeinfo/*",
  "/ap/*",
  "/actor",
  "/actor/*",
  "/inbox",
  "/emojis/*",
];

export function notSetUp(c: Context): Response {
  return c.json({ error: "This server has not been set up yet" }, 503);
}

// skip: requests whose handler decides the host itself.
export function requireSetup(build: (env: Env) => string, store: StoreResolver, skip?: (c: Context) => boolean) {
  return createMiddleware<{ Bindings: Env; Variables: { domain: string } }>(async (c, next) => {
    if (skip?.(c) === true) {
      return next();
    }
    const domain = await callStore(() => store(c.env).instanceDomain(build(c.env)));
    if (domain === null) {
      return notSetUp(c);
    }
    const away = offDomain(c.req.raw, domain);
    if (away !== null) {
      return away;
    }
    c.set("domain", domain);
    await next();
  });
}

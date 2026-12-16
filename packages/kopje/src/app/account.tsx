import type { Hono } from "hono";

import { coreStore } from "../db/core-store";
import { clientIp } from "../platform/http-url";
import { logWarn } from "../platform/log";
import { safeFetch } from "../platform/safe-fetch";
import { verifyAccessJwt } from "../security/access-jwt";
import { wrappedKey } from "../security/key-wrap";
import { randomToken, sha256Hex } from "../security/tokens";
import { returnPath, SESSION_COOKIE } from "../web/session";
import { clearHostCookie, message, SESSION_LIFETIME_S, setHostCookie, signedInPost, type Web } from "./context";

// Sign-in through Cloudflare Access and the web session (docs/web-pages.md).

export function registerAccountRoutes(app: Hono<Web>): void {
  app.get("/login", async (c) => {
    if (!(await c.env.LOGIN_LIMIT.limit({ key: clientIp(c.req.raw) })).success) {
      return message(c, "busy");
    }
    const store = coreStore(c.env);
    const { config } = await store.instance();
    if (config.admin_account_id === null) {
      return c.redirect("/setup", 302);
    }
    const access = await verifyAccessJwt(
      c.req.header("cf-access-jwt-assertion"),
      { teamDomain: config.access_team_domain ?? "", aud: config.access_login_aud ?? "" },
      { fetch: safeFetch, now: Date.now },
    );
    if (!access.ok) {
      logWarn("kopje.login.refused", { reason: access.reason });
      return message(c, "failed");
    }
    const email = access.email.toLowerCase();
    const token = randomToken();
    const session = { token_hash: await sha256Hex(token), expires_at: Date.now() + SESSION_LIFETIME_S * 1000 };
    let signedIn = await store.signIn(email, session);
    const kek = c.env.USER_KEK ?? "";
    const invited = async () =>
      (await store.invitations()).invitations.some((invitation) => invitation.email === email);
    if (!signedIn && kek !== "" && (await invited())) {
      signedIn = await store.signIn(email, session, await wrappedKey(kek));
    }
    if (!signedIn) {
      logWarn("kopje.login.refused", { reason: "no account" });
      return message(c, "failed");
    }
    setHostCookie(c, SESSION_COOKIE, token, SESSION_LIFETIME_S, "Lax");
    return c.redirect(returnPath(c.req.query("return")), 302);
  });

  app.post("/logout", async (c) => {
    const post = await signedInPost(c);
    if (post instanceof Response) {
      return post;
    }
    const { account, hash } = post.session;
    await coreStore(c.env).revoke({ accountId: account.id, sessionHash: hash, others: false });
    clearHostCookie(c, SESSION_COOKIE);
    return message(c, "signedOut");
  });
}

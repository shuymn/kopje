import type { Context, Hono } from "hono";

import { coreStore } from "../db/core-store";
import { federateProfile } from "../federation/fanout";
import { presentCredentialAccount } from "../mastodon/presenters";
import { profileChange } from "../mastodon/profile";
import { clientIp } from "../platform/http-url";
import { logWarn } from "../platform/log";
import { safeFetch } from "../platform/safe-fetch";
import { verifyAccessJwt } from "../security/access-jwt";
import { wrappedKey } from "../security/key-wrap";
import { randomToken, sha256Hex } from "../security/tokens";
import { PRIVATE_HEADERS } from "../web/headers";
import { SettingsPage } from "../web/pages/settings";
import { csrfMatches, csrfToken, returnPath, sameOrigin, SESSION_COOKIE } from "../web/session";
import { noticeOf } from "../web/strings";
import {
  clearHostCookie,
  formOf,
  message,
  page,
  SESSION_LIFETIME_S,
  sessionOf,
  setHostCookie,
  siteOf,
  type Web,
  type WebSession,
} from "./context";

// Sign-in through Cloudflare Access, the web session, and the signed-in settings page (docs/web-pages.md).

async function settingsPage(c: Context<Web>, session: WebSession, problems: string[]) {
  const store = coreStore(c.env);
  const [{ config }, granted] = await Promise.all([
    store.instance(),
    store.authorizations(session.account.id, session.hash),
  ]);
  const site = siteOf(config, c.req.url);
  const apps = granted.apps.map((app) => ({
    clientId: app.client_id,
    name: app.name,
    website: app.website,
    scopes: [...new Set(app.scopes.split(" "))],
    authorizedAt: new Date(app.authorized_at).toISOString(),
  }));
  return page(
    c,
    <SettingsPage
      chrome={site}
      account={presentCredentialAccount(session.account, site.domain)}
      authorizations={{ apps, otherSessions: granted.otherSessions }}
      csrf={await csrfToken(session.token)}
      notice={problems.length > 0 ? null : noticeOf(c.req.query("notice"))}
      problems={problems}
    />,
    problems.length > 0 ? 422 : 200,
    PRIVATE_HEADERS,
  );
}

async function signedInPost(
  c: Context<Web>,
): Promise<{ session: WebSession; form: Record<string, string> } | Response> {
  const [session, form] = await Promise.all([sessionOf(c), formOf(c)]);
  if (session === null || !sameOrigin(c.req.raw) || !(await csrfMatches(session.token, form.csrf))) {
    return message(c, "forbidden");
  }
  return { session, form };
}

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

  app.get("/settings", async (c) => {
    const session = await sessionOf(c);
    return session === null ? c.redirect("/login?return=%2Fsettings", 302) : settingsPage(c, session, []);
  });

  app.post("/settings/profile", async (c) => {
    const post = await signedInPost(c);
    if (post instanceof Response) {
      return post;
    }
    const change = profileChange(post.form);
    if ("errors" in change) {
      return settingsPage(c, post.session, change.errors);
    }
    const saved = await coreStore(c.env).updateProfile(post.session.account.id, change.patch);
    if (saved !== null) {
      await federateProfile(c.env, saved);
    }
    return c.redirect("/settings?notice=saved", 303);
  });

  app.post("/settings/authorizations/revoke", async (c) => {
    const post = await signedInPost(c);
    if (post instanceof Response) {
      return post;
    }
    await coreStore(c.env).revoke({ accountId: post.session.account.id, clientId: post.form.client_id ?? "" });
    return c.redirect("/settings?notice=revoked", 303);
  });

  app.post("/settings/sessions/revoke", async (c) => {
    const post = await signedInPost(c);
    if (post instanceof Response) {
      return post;
    }
    const { account, hash } = post.session;
    await coreStore(c.env).revoke({ accountId: account.id, sessionHash: hash, others: true });
    return c.redirect("/settings?notice=sessions", 303);
  });
}

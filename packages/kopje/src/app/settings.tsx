import type { Context, Hono } from "hono";

import { coreStore } from "../db/core-store";
import { PROFILE_IMAGE_LABEL, PROFILE_IMAGES, saveProfile } from "../mastodon/accounts";
import { presentCredentialAccount } from "../mastodon/presenters";
import { profileChange } from "../mastodon/profile";
import { exceedsUpload, PROFILE_IMAGE_BYTES, uploadOf } from "../mastodon/uploads";
import { PRIVATE_HEADERS } from "../web/headers";
import { SettingsPage } from "../web/pages/settings";
import { csrfToken, sameOrigin } from "../web/session";
import { noticeOf } from "../web/strings";
import { message, page, sessionOf, signedInPost, siteOf, type Web, type WebSession } from "./context";

// The signed-in settings page (docs/web-pages.md): the profile with its avatar and header, the authorized apps and
// the other web sessions.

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

export function registerSettingsRoutes(app: Hono<Web>): void {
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
    const saved = "errors" in change ? change : await saveProfile(c.env, post.session.account, change.patch, {});
    return "errors" in saved ? settingsPage(c, post.session, saved.errors) : c.redirect("/settings?notice=saved", 303);
  });

  for (const kind of PROFILE_IMAGES) {
    app.post(`/settings/${kind}`, async (c) => {
      const label = PROFILE_IMAGE_LABEL[kind];
      // Told by its declared length alone, before the body, and the CSRF token in it, is read: nothing is changed.
      if (exceedsUpload(c, PROFILE_IMAGE_BYTES)) {
        const session = sameOrigin(c.req.raw) ? await sessionOf(c) : null;
        const megabytes = PROFILE_IMAGE_BYTES / (1024 * 1024);
        return session === null
          ? message(c, "forbidden")
          : settingsPage(c, session, [`${label} file size must be less than ${megabytes} MB`]);
      }
      const post = await signedInPost(c);
      if (post instanceof Response) {
        return post;
      }
      const file = await uploadOf(c, "file");
      const saved =
        file === null
          ? { errors: [`${label} can't be blank`] }
          : await saveProfile(c.env, post.session.account, {}, { [kind]: file });
      return "errors" in saved
        ? settingsPage(c, post.session, saved.errors)
        : c.redirect(`/settings?notice=${kind}`, 303);
    });
  }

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

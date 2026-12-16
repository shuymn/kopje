import type { Context, Hono } from "hono";
import type { FC } from "hono/jsx";

import type { FollowOutcome } from "../core/model";
import { coreStore } from "../db/core-store";
import { deliverFollow } from "../federation/delivery";
import { presentAccount, presentStatus } from "../mastodon/presenters";
import { searchFor } from "../mastodon/social";
import { WEB_URL_LIMIT } from "../platform/http-url";
import { PRIVATE_HEADERS } from "../web/headers";
import { InteractionPage, InteractionResultPage } from "../web/pages/interaction";
import { MessagePage } from "../web/pages/message";
import { csrfMatches, csrfToken, sameOrigin } from "../web/session";
import type { InteractionTarget, Site } from "../web/types";
import { useUi } from "../web/ui";
import { address } from "../web/view/account";
import { formOf, message, page, sessionOf, siteOf, type Web, type WebSession } from "./context";

// /authorize_interaction (WEB-4): where another server sends a signed-in person to follow an account or open a
// status from here. Looking up asks other servers, so it is a POST behind the session's CSRF token.

const PATH = "/authorize_interaction";

// The target comes back in the query after signing in. Slashes stay literal: returnPath refuses an encoded one.
function signInFirst(c: Context<Web>, uri: string) {
  const back = uri === "" ? PATH : `${PATH}?uri=${encodeURIComponent(uri).replaceAll("%2F", "/")}`;
  return c.redirect(`/login?return=${encodeURIComponent(back)}`, 302);
}

type Post = { session: WebSession; form: Record<string, string>; site: Site };

async function postOf(c: Context<Web>): Promise<Post | Response> {
  const [session, form] = await Promise.all([sessionOf(c), formOf(c)]);
  if (session === null) {
    return signInFirst(c, form.uri ?? "");
  }
  if (!sameOrigin(c.req.raw) || !(await csrfMatches(session.token, form.csrf))) {
    return message(c, "forbidden");
  }
  return { session, form, site: siteOf((await coreStore(c.env).instance()).config, c.req.url) };
}

// VIS-4: read as an anonymous viewer, so the page shows nothing only the signed-in account may read.
async function targetOf(c: Context<Web>, uri: string, domain: string): Promise<InteractionTarget> {
  if (uri === "" || uri.length > WEB_URL_LIMIT) {
    return { kind: "not_found" };
  }
  const hits = await searchFor(c.env, { text: uri, resolve: true, host: domain, viewerId: null, limit: 1 });
  const [account] = hits.accounts;
  const [status] = hits.statuses;
  if (account !== undefined) {
    return { kind: "account", account: presentAccount(account, domain) };
  }
  return status === undefined ? { kind: "not_found" } : { kind: "status", status: presentStatus(status, domain, null) };
}

const NotFound: FC<{ site: Site }> = ({ site }) => {
  const { m } = useUi();
  return (
    <MessagePage
      chrome={site}
      title={m.interact.notFoundTitle}
      message={m.interact.notFound}
      link={{ href: PATH, text: m.interact.lookUpAnother }}
    />
  );
};

const Followed: FC<{ site: Site; outcome: FollowOutcome }> = ({ site, outcome }) => {
  const { m } = useUi();
  const who = <strong>{address(presentAccount(outcome.target, site.domain), site.domain)}</strong>;
  const following = outcome.state === "accepted";
  return (
    <MessagePage
      chrome={site}
      title={following ? m.interact.followedTitle : m.interact.requestedTitle}
      message={following ? m.interact.followed(who) : m.interact.requested(who)}
      link={{ href: PATH, text: m.interact.lookUpAnother }}
    />
  );
};

export function registerInteractionRoutes(app: Hono<Web>): void {
  app.get(PATH, async (c) => {
    const uri = (c.req.query("uri") ?? "").slice(0, WEB_URL_LIMIT);
    const session = await sessionOf(c);
    if (session === null) {
      return signInFirst(c, uri);
    }
    const site = siteOf((await coreStore(c.env).instance()).config, c.req.url);
    const csrf = await csrfToken(session.token);
    return page(c, <InteractionPage site={site} uri={uri} csrf={csrf} />, 200, PRIVATE_HEADERS);
  });

  app.post(PATH, async (c) => {
    const post = await postOf(c);
    if (post instanceof Response) {
      return post;
    }
    const { session, form, site } = post;
    const uri = (form.uri ?? "").trim();
    const target = await targetOf(c, uri, site.domain);
    if (target.kind === "not_found") {
      return page(c, <NotFound site={site} />, 404, PRIVATE_HEADERS);
    }
    const csrf = await csrfToken(session.token);
    return page(c, <InteractionResultPage site={site} target={target} uri={uri} csrf={csrf} />, 200, PRIVATE_HEADERS);
  });

  app.post(`${PATH}/follow`, async (c) => {
    const post = await postOf(c);
    if (post instanceof Response) {
      return post;
    }
    const { session, form, site } = post;
    const outcome = await coreStore(c.env).commitFollow({
      kind: "request",
      followerId: session.account.id,
      targetId: form.account_id ?? "",
    });
    if (outcome === null || outcome === "forbidden") {
      return page(c, <NotFound site={site} />, 404, PRIVATE_HEADERS);
    }
    await deliverFollow(c.env, outcome);
    return page(c, <Followed site={site} outcome={outcome} />, 200, PRIVATE_HEADERS);
  });
}

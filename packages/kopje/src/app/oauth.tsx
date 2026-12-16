import type { Context, Hono } from "hono";

import { coreStore } from "../db/core-store";
import { DEFAULT_SCOPES, OOB_REDIRECT, parseScopes, withinScopes } from "../security/scopes";
import { PKCE_CHALLENGE, randomToken, sha256Hex } from "../security/tokens";
import { CONSENT_HEADERS, PRIVATE_HEADERS } from "../web/headers";
import { CodePage, type ConsentFields, ConsentPage } from "../web/pages/oauth";
import { csrfMatches, csrfToken, LOGIN_COOKIE, LOGIN_LIFETIME_S, sameOrigin } from "../web/session";
import { clearHostCookie, formOf, hostCookie, message, page, sessionOf, setHostCookie, type Web } from "./context";

// /oauth/authorize: the consent page and the code it grants (RFC 6749 §4.1, RFC 7636).

const CODE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_REQUEST = 2048;

async function authorizationOf(c: Context<Web>, params: URLSearchParams) {
  const get = (name: string) => params.get(name) ?? undefined;
  const app = await coreStore(c.env).oauthApp(get("client_id") ?? "");
  const redirectUri = get("redirect_uri") ?? "";
  if (app === null || !(JSON.parse(app.redirect_uris_json) as string[]).includes(redirectUri)) {
    return null;
  }
  const scopes = parseScopes(get("scope") ?? DEFAULT_SCOPES);
  const challenge = get("code_challenge");
  const pkce = challenge === undefined || (get("code_challenge_method") === "S256" && PKCE_CHALLENGE.test(challenge));
  if (scopes === null || !withinScopes(scopes, app.scopes.split(" ")) || !pkce || get("response_type") !== "code") {
    return null;
  }
  const fields: ConsentFields = {
    client_id: app.client_id,
    redirect_uri: redirectUri,
    scope: scopes.join(" "),
    state: get("state"),
    code_challenge: challenge,
    code_challenge_method: challenge === undefined ? undefined : "S256",
  };
  return { app, scopes, fields };
}

export function registerOAuthPages(app: Hono<Web>): void {
  app.get("/oauth/authorize", async (c) => {
    const asked = new URL(c.req.url).search;
    const resumed = asked === "" ? hostCookie(c, LOGIN_COOKIE) : undefined;
    const search = resumed ?? asked;
    const request = search.length > MAX_REQUEST ? null : await authorizationOf(c, new URLSearchParams(search));
    if (request === null) {
      return message(c, "invalid");
    }
    const session = await sessionOf(c);
    if (session === null && resumed === undefined) {
      setHostCookie(c, LOGIN_COOKIE, search, LOGIN_LIFETIME_S, "Lax");
      return c.redirect("/login?return=%2Foauth%2Fauthorize", 302);
    }
    clearHostCookie(c, LOGIN_COOKIE);
    if (session === null) {
      return message(c, "failed");
    }
    return page(
      c,
      <ConsentPage
        appName={request.app.name}
        website={request.app.website}
        username={session.account.username}
        domain={new URL(session.account.uri).host}
        scopes={request.scopes}
        fields={{ ...request.fields, csrf: await csrfToken(session.token) }}
      />,
      200,
      CONSENT_HEADERS,
    );
  });

  app.post("/oauth/authorize", async (c) => {
    const [session, form] = await Promise.all([sessionOf(c), formOf(c)]);
    if (session === null || !sameOrigin(c.req.raw) || !(await csrfMatches(session.token, form.csrf))) {
      return message(c, "forbidden");
    }
    const request = await authorizationOf(c, new URLSearchParams({ ...form, response_type: "code" }));
    if (request === null) {
      return message(c, "invalid");
    }
    const { fields } = request;
    const target = fields.redirect_uri === OOB_REDIRECT ? null : new URL(fields.redirect_uri);
    if (fields.state !== undefined) {
      target?.searchParams.set("state", fields.state);
    }
    if (form.decision !== "approve") {
      target?.searchParams.set("error", "access_denied");
      return target === null ? message(c, "cancelled") : c.redirect(target.href, 302);
    }
    const code = randomToken();
    const now = Date.now();
    await coreStore(c.env).createCode({
      code_hash: await sha256Hex(code),
      client_id: fields.client_id,
      account_id: session.account.id,
      redirect_uri: fields.redirect_uri,
      scopes: fields.scope,
      code_challenge: fields.code_challenge ?? null,
      created_at: now,
      expires_at: now + CODE_LIFETIME_MS,
    });
    if (target === null) {
      return page(c, <CodePage code={code} />, 200, PRIVATE_HEADERS);
    }
    target.searchParams.set("code", code);
    return c.redirect(target.href, 302);
  });
}

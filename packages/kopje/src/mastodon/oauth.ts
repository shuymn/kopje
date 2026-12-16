import type { Hono } from "hono";
import { base64url } from "jose";

import type { OAuthAppRow } from "../core/model";
import { coreStore } from "../db/core-store";
import { clientIp, httpUrl } from "../platform/http-url";
import { DEFAULT_SCOPES, OOB_REDIRECT, parseScopes, SCOPES, withinScopes } from "../security/scopes";
import { hashSecret, PKCE_VERIFIER, pkceChallenge, randomToken, sha256Hex, verifySecret } from "../security/tokens";
import { type Api, formFields, principalOf } from "./http";
import { APP_NAME_LIMIT, APP_WEBSITE_LIMIT } from "./types";

// App registration and the token endpoints (RFC 6749, 7009, 7636, 8414). The consent page is src/web's.

const MAX_REDIRECT_URIS = 10;

// Any scheme an app registers (a native app's own included), but none a browser would run or read locally.
function validRedirect(uri: string): boolean {
  return (
    uri === OOB_REDIRECT ||
    (URL.canParse(uri) && uri.length <= APP_WEBSITE_LIMIT && !/^(?:javascript|data|vbscript|file):|#/i.test(uri))
  );
}

function redirectUris(form: Record<string, string>): string[] {
  const listed = Object.keys(form).filter((key) => key.startsWith("redirect_uris["));
  const uris = [form.redirect_uris ?? "", ...listed.map((key) => form[key] ?? "")].flatMap((uri) => uri.split(/\s+/));
  return [...new Set(uris.filter((uri) => uri !== ""))];
}

function appProblem(name: string, uris: string[], scopes: string[] | null, website: string | null): string | null {
  if (name === "" || [...name].length > APP_NAME_LIMIT) {
    return "Application name is invalid";
  }
  if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(validRedirect)) {
    return "Redirect URI must be an absolute URI";
  }
  if (website !== null && (httpUrl(website) === null || website.length > APP_WEBSITE_LIMIT)) {
    return "Website is not a valid URL";
  }
  return scopes === null ? "Scopes doesn't match configured on the server" : null;
}

// The VAPID public key as clients subscribe with it: the uncompressed P-256 point, base64url.
function vapidKey(env: Env): string | undefined {
  try {
    const jwk = JSON.parse(env.VAPID_JWK ?? "") as JsonWebKey;
    const x = base64url.decode(jwk.x ?? "");
    const y = base64url.decode(jwk.y ?? "");
    return x.length === 32 && y.length === 32 ? base64url.encode(new Uint8Array([4, ...x, ...y])) : undefined;
  } catch {
    return undefined;
  }
}

function presentApp(app: OAuthAppRow, env: Env) {
  const uris = JSON.parse(app.redirect_uris_json) as string[];
  const vapid = vapidKey(env);
  return {
    id: app.client_id,
    name: app.name,
    website: app.website,
    scopes: app.scopes.split(" "),
    redirect_uris: uris,
    redirect_uri: uris.join("\n"),
    ...(vapid === undefined ? {} : { vapid_key: vapid }),
  };
}

const invalid = (error: string, description: string) => ({ error, error_description: description });

function basicCredentials(authHeader: string | undefined): { clientId: string; clientSecret: string } | null {
  const match = /^Basic\s+(\S+)$/i.exec(authHeader ?? "");
  if (match?.[1] === undefined) {
    return null;
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(match[1]), (ch) => ch.charCodeAt(0)),
    );
    const colon = decoded.indexOf(":");
    return colon === -1 ? null : { clientId: decoded.slice(0, colon), clientSecret: decoded.slice(colon + 1) };
  } catch {
    return null;
  }
}

// Authenticates the OAuth client via client_secret_basic or client_secret_post (RFC 6749 §2.3).
async function clientOf(
  env: Env,
  authHeader: string | undefined,
  form: Record<string, string>,
): Promise<OAuthAppRow | null> {
  const hasBasic = /^Basic\s/i.test(authHeader ?? "");
  if (hasBasic && form.client_secret !== undefined) {
    return null;
  }
  const creds = hasBasic
    ? basicCredentials(authHeader)
    : form.client_id !== undefined && form.client_secret !== undefined
      ? { clientId: form.client_id, clientSecret: form.client_secret }
      : null;
  if (creds === null) {
    return null;
  }
  const app = await coreStore(env).oauthApp(creds.clientId);
  return app !== null && (await verifySecret(creds.clientSecret, app.client_secret_hash)) ? app : null;
}

export function registerOAuthRoutes(api: Hono<Api>): void {
  api.get("/.well-known/oauth-authorization-server", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      app_registration_endpoint: `${origin}/api/v1/apps`,
      scopes_supported: SCOPES,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "client_credentials"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    });
  });

  api.post("/api/v1/apps", async (c) => {
    if (!(await c.env.APP_REGISTRATION_LIMIT.limit({ key: clientIp(c.req.raw) })).success) {
      return c.json({ error: "Too many requests" }, 429);
    }
    const form = await formFields(c);
    const name = form.client_name?.trim() ?? "";
    const uris = redirectUris(form);
    const scopes = parseScopes(form.scopes ?? DEFAULT_SCOPES);
    const website = form.website === undefined || form.website === "" ? null : form.website;
    const problem = appProblem(name, uris, scopes, website);
    if (problem !== null || scopes === null) {
      return c.json({ error: `Validation failed: ${problem ?? ""}` }, 422);
    }
    const secret = randomToken();
    const app: OAuthAppRow = {
      client_id: randomToken(),
      client_secret_hash: await hashSecret(secret),
      name,
      website,
      redirect_uris_json: JSON.stringify(uris),
      scopes: scopes.join(" "),
      created_at: Date.now(),
    };
    await coreStore(c.env).createApp(app);
    return c.json({ ...presentApp(app, c.env), client_id: app.client_id, client_secret: secret });
  });

  api.get("/api/v1/apps/verify_credentials", async (c) => {
    const app = (await principalOf(c))?.app ?? null;
    return app === null ? c.json({ error: "The access token is invalid" }, 401) : c.json(presentApp(app, c.env));
  });

  api.post("/oauth/token", async (c) => {
    const form = await formFields(c);
    const store = coreStore(c.env);
    const app = await clientOf(c.env, c.req.header("authorization"), form);
    if (app === null) {
      return c.json(invalid("invalid_client", "Client authentication failed"), 401);
    }
    const token = randomToken();
    const row = { token_hash: await sha256Hex(token), client_id: app.client_id, created_at: Date.now() };
    let granted: { scopes: string; created_at: number } | null = null;
    if (form.grant_type === "client_credentials") {
      const scopes = parseScopes(form.scope ?? DEFAULT_SCOPES);
      if (scopes === null || !withinScopes(scopes, app.scopes.split(" "))) {
        return c.json(invalid("invalid_scope", "The requested scope is invalid, unknown, or malformed"), 400);
      }
      granted = { ...row, scopes: scopes.join(" ") };
      await store.createToken({ ...row, account_id: null, scopes: granted.scopes });
    } else if (form.grant_type === "authorization_code") {
      const verifier = form.code_verifier;
      granted = await store.redeemCode({
        codeHash: await sha256Hex(form.code ?? ""),
        clientId: app.client_id,
        redirectUri: form.redirect_uri ?? "",
        challenge: verifier !== undefined && PKCE_VERIFIER.test(verifier) ? await pkceChallenge(verifier) : null,
        tokenHash: row.token_hash,
      });
      if (granted === null) {
        return c.json(invalid("invalid_grant", "The authorization code is invalid, expired or was already used"), 400);
      }
    } else {
      return c.json(invalid("unsupported_grant_type", "The authorization grant type is not supported"), 400);
    }
    c.header("cache-control", "no-store");
    const created = Math.floor(granted.created_at / 1000);
    return c.json({ access_token: token, token_type: "Bearer", scope: granted.scopes, created_at: created });
  });

  // RFC 7009 §2.2: 200 whether or not the token existed; only the client it was issued to may revoke it.
  api.post("/oauth/revoke", async (c) => {
    const form = await formFields(c);
    const app = await clientOf(c.env, c.req.header("authorization"), form);
    if (app === null) {
      return c.json(invalid("unauthorized_client", "You are not authorized to revoke this token"), 403);
    }
    await coreStore(c.env).revoke({ tokenHash: await sha256Hex(form.token ?? ""), clientId: app.client_id });
    return c.json({});
  });
}

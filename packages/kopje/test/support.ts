import { exports } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { vi } from "vitest";

import worker from "../src/worker";
import { validateApiResponse } from "./contracts";

export const ORIGIN = "https://kopje.test";
export const TEAM = "team.cloudflareaccess.com";
export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const SERVICE_TOKEN = "cli.access";
export const OWNER_EMAIL = "owner@kopje.test";
export const API_TOKEN = "cf-api-token-used-once";

export type Jar = Map<string, string>;

// One body at most: `form` (urlencoded), `json`, or `multipart`. `env` answers through the Worker's module with
// those bindings instead of the runtime's own.
type CallInit = {
  method?: string;
  jar?: Jar;
  form?: Record<string, string> | URLSearchParams;
  json?: unknown;
  multipart?: Record<string, string | File>;
  headers?: Record<string, string>;
  origin?: string | null;
  host?: string;
  env?: Env;
};

function multipartOf(parts: Record<string, string | File>): FormData {
  const body = new FormData();
  for (const [name, value] of Object.entries(parts)) {
    body.append(name, value);
  }
  return body;
}

export async function call(path: string, init: CallInit = {}): Promise<Response> {
  const base = init.host ?? ORIGIN;
  const headers = new Headers(init.headers);
  if (init.jar !== undefined && init.jar.size > 0) {
    headers.set("cookie", [...init.jar].map(([name, value]) => `${name}=${value}`).join("; "));
  }
  let body: string | FormData | null = null;
  if (init.form !== undefined) {
    body = new URLSearchParams(init.form).toString();
    headers.set("content-type", "application/x-www-form-urlencoded");
  } else if (init.json !== undefined) {
    body = JSON.stringify(init.json);
    headers.set("content-type", "application/json");
  } else if (init.multipart !== undefined) {
    body = multipartOf(init.multipart);
  }
  const origin = init.origin === undefined ? base : init.origin;
  if (body !== null && origin !== null) {
    headers.set("origin", origin);
  }
  const method = init.method ?? (body === null ? "GET" : "POST");
  const request = new Request(`${base}${path}`, { method, headers, body, redirect: "manual" });
  const response =
    init.env === undefined
      ? await exports.default.fetch(request)
      : await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, init.env, {} as ExecutionContext);
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (value === "") {
      init.jar?.delete(name);
    } else {
      init.jar?.set(name, value);
    }
  }
  await holdToContract(response, path, method);
  return response;
}

// Every 200 JSON answer of the Mastodon API is held to its wire contract (test/contracts.ts), whoever asked.
async function holdToContract(response: Response, path: string, method: string): Promise<void> {
  if (response.status === 200 && (response.headers.get("content-type") ?? "").includes("application/json")) {
    validateApiResponse(path, method, response.status, await response.clone().json());
  }
}

export function csrfOf(html: string): string {
  return /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
}

type AccessApp = { id: string; aud: string; name: string; body: Record<string, unknown> };

export type Outbound = {
  apps: AccessApp[];
  serviceTokens: { id: string; client_id: string; name: string }[];
  requests: { method: string; url: string; authorization: string | null }[];
  assertion: (aud: string, claims: Record<string, unknown>) => Promise<string>;
  fightMode: boolean;
};

const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

// Installs the outbound answers; `vi.unstubAllGlobals()` removes them.
export async function installOutbound(): Promise<Outbound> {
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const outbound: Outbound = {
    apps: [],
    serviceTokens: [{ id: "service-token-uuid", client_id: SERVICE_TOKEN, name: "cli" }],
    requests: [],
    fightMode: false,
    assertion: (aud, claims) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer(`https://${TEAM}`)
        .setAudience(aud)
        .setExpirationTime("5m")
        .sign(keys.privateKey),
  };
  const access = async (method: string, url: URL, request: Request): Promise<Response> => {
    const path = url.pathname.replace(`/client/v4/accounts/${ACCOUNT_ID}/access`, "");
    if (path === "/organizations") {
      return ok({ auth_domain: TEAM, name: "Test team" });
    }
    if (path === "/service_tokens") {
      return ok(outbound.serviceTokens);
    }
    if (path === "/apps" && method === "GET") {
      const name = url.searchParams.get("name");
      const aud = url.searchParams.get("aud");
      return ok(
        outbound.apps.filter((app) => (name === null || app.name === name) && (aud === null || app.aud === aud)),
      );
    }
    const body = await request.json<Record<string, unknown>>();
    let app = outbound.apps.find((candidate) => path === `/apps/${candidate.id}`);
    if (method === "POST" && path === "/apps") {
      app = { id: `app-${outbound.apps.length + 1}`, aud: `${outbound.apps.length + 1}`.repeat(64), name: "", body };
      outbound.apps.push(app);
    }
    if (app === undefined) {
      return Response.json({ success: false, errors: [{ message: "not found" }], result: null }, { status: 404 });
    }
    app.name = String(body.name);
    app.body = body;
    return ok({ id: app.id, aud: app.aud, name: app.name });
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    outbound.requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.get("authorization"),
    });
    if (url.host === TEAM && url.pathname === "/cdn-cgi/access/certs") {
      return Response.json({ keys: [jwk] });
    }
    if (url.host !== "api.cloudflare.com") {
      return new Response("unexpected outbound request", { status: 599 });
    }
    if (url.pathname === "/client/v4/accounts") {
      return ok([{ id: ACCOUNT_ID }]);
    }
    if (url.pathname === "/client/v4/zones") {
      return ok(url.searchParams.get("name") === "kopje.test" ? [{ id: "zone-1" }] : []);
    }
    if (url.pathname === "/client/v4/zones/zone-1/bot_management") {
      return ok({ fight_mode: outbound.fightMode });
    }
    return access(request.method, url, request);
  });
  return outbound;
}

// Signs an owner in through /login and returns the browser's jar.
export async function signIn(outbound: Outbound, loginAud: string, email: string): Promise<Jar> {
  const jar: Jar = new Map();
  const assertion = await outbound.assertion(loginAud, { email, sub: `user-${email}` });
  await call("/login", { jar, headers: { "cf-access-jwt-assertion": assertion } });
  return jar;
}

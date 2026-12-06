import { type Context, Hono } from "hono";

import { type Client, type IssueCodeResult, type LoginAccount, OOB_REDIRECT_URI } from "../domain/oauth";
import { type ApiDeps, storeCall } from "../mastodon/context";
import { maintenanceError } from "../mastodon/errors";
import { type Params, readParams, readQuery } from "../mastodon/params";
import { readConfig, userKek } from "../platform/config";
import { decidesHost, offDomain } from "../platform/instance-host";
import { railsBlank } from "../platform/rails-blank";
import { verifyAccessJwt } from "../security/access-jwt";
import { generateWrappedKey, type KeyGen } from "../security/key-wrap";
import { DEFAULT_SCOPES, parseScopes, withinScopes } from "../security/scopes";
import { PKCE_CHALLENGE, sha256Hex } from "../security/tokens";
import { onHost } from "../web/components/layout";
import { MessagePage } from "../web/pages/message";
import { CodePage, ConsentPage, type ConsentFields } from "../web/pages/oauth";
import { STRINGS } from "../web/strings";
import { CONSENT_HEADERS, PRIVATE_HEADERS } from "./web-headers";

// /oauth/authorize, the only route behind Cloudflare Access: both methods answer only on the instance domain (WEB-1,
// WEB-6), verify the Access assertion, then resolve its email to a local account or an invitation (AUTH-9); the GET
// writes nothing. `lang` has no effect, as the UI is English only for now, until it is translated. `prompt` and
// `force_login` have none: Access signs the user in, and nobody signs up (MD-1). The pages are the private pages'
// (WEB-2) without the site's chrome, which would add a Store read to the flow.

export type AuthorizeDeps = ApiDeps & { fetch: typeof fetch; keygen: KeyGen };

type AuthorizeEnv = { Bindings: Env };

const ACCESS_HEADER = "cf-access-jwt-assertion";
const MAX_STATE = 2000;

function page(
  c: Context,
  status: 200 | 400 | 403 | 503,
  body: Parameters<Context["html"]>[0],
  headers: Record<string, string> = PRIVATE_HEADERS,
): Response | Promise<Response> {
  return c.html(onHost(c.req.url, body), status, headers);
}

function message(c: Context, status: 400 | 403 | 503, title: string, text: string): Response | Promise<Response> {
  return page(c, status, <MessagePage chrome={null} title={title} message={text} />);
}

const M = STRINGS.oauth;
const P = M.problems;

type AuthorizationRequest = {
  client: Client;
  redirectUri: string;
  scopes: string[];
  state: string | undefined;
  codeChallenge: string | null;
};

type AuthorizationError = { error: string; description: string; text: string };

const RESPONSE_MODES = ["query", "fragment", "form_post"];

// RFC 6749 §4.1.2.1: errors of the client and its redirect URI are shown on the page, never sent to an unverified
// redirect URI; every later error goes back to it with the state.
function validateRedirect(client: Client, get: (name: string) => string | undefined): string | null {
  const only = client.redirectUris.length === 1 ? client.redirectUris[0] : undefined;
  const redirectUri = get("redirect_uri") ?? only;
  return redirectUri !== undefined && client.redirectUris.includes(redirectUri) ? redirectUri : null;
}

function validate(
  client: Client,
  redirectUri: string,
  state: string | undefined,
  get: (name: string) => string | undefined,
): AuthorizationRequest | AuthorizationError {
  const responseType = get("response_type");
  if (responseType !== "code") {
    return responseType === undefined
      ? { error: "invalid_request", description: "The response type is missing.", text: P.missingResponseType }
      : {
          error: "unsupported_response_type",
          description: "The response type is not supported.",
          text: P.unsupportedResponseType,
        };
  }
  // Doorkeeper's response modes, checked in its order; every answer goes in the query, since Mastodon's consent form
  // carries no mode and Kopje always shows the form.
  const mode = get("response_mode");
  if (mode !== undefined && !railsBlank(mode) && !RESPONSE_MODES.includes(mode)) {
    return {
      error: "unsupported_response_mode",
      description: "The authorization server does not support this response mode.",
      text: P.unsupportedResponseMode,
    };
  }
  // Doorkeeper's PreAuthorization: an absent or blank scope (railsBlank) is the default.
  const scope = get("scope");
  const scopes = parseScopes(scope === undefined || railsBlank(scope) ? DEFAULT_SCOPES : scope);
  if (scopes === null || !withinScopes(scopes, client.scopes)) {
    return {
      error: "invalid_scope",
      description: "The requested scope is invalid, unknown, or not allowed for this application.",
      text: P.invalidScope,
    };
  }
  const challenge = get("code_challenge");
  if (challenge !== undefined && (get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE.test(challenge))) {
    return {
      error: "invalid_request",
      description: "Only S256 PKCE challenges are supported.",
      text: P.unsupportedChallenge,
    };
  }
  return { client, redirectUri, scopes, state, codeChallenge: challenge ?? null };
}

function authorizationError(
  c: Context,
  redirectUri: string,
  state: string | undefined,
  { error, description, text }: AuthorizationError,
): Response | Promise<Response> {
  return redirectUri === OOB_REDIRECT_URI
    ? message(c, 400, M.failedTitle, M.failed(error, text))
    : redirectTo(redirectUri, { error, error_description: description, state });
}

// RFC 6749 §3.1: each parameter at most once.
const AUTHORIZE_PARAMS = [
  "response_type",
  "response_mode",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "decision",
];

type Checked =
  | { request: AuthorizationRequest; email: string; firstParty: boolean; domain: string }
  | { response: Response | Promise<Response> };

// The host, then Access, then the client, so nothing about registered clients is disclosed to a caller Access did not
// admit (WEB-6). The host is the request URL's, which the platform routes by; the Host header is not read.
async function check(
  c: Context<AuthorizeEnv>,
  deps: AuthorizeDeps,
  params: Params,
  fixed: Record<string, string> = {},
): Promise<Checked> {
  const get = (name: string) => fixed[name] ?? params.get(name);
  const clientId = get("client_id") ?? "";
  const context = await storeCall(c, deps, (s, b) => s.authorizeContext(b, { clientId }));
  if (context.domain === null || context.access === null) {
    return { response: message(c, 503, M.notSetUpTitle, M.notSetUp) };
  }
  const away = offDomain(c.req.raw, context.domain);
  if (away !== null) {
    return { response: away };
  }
  const identity = await verifyAccessJwt(c.req.header(ACCESS_HEADER), context.access, deps);
  if (!identity.ok) {
    console.warn({ event: "kopje.authorize.access-denied", reason: identity.reason });
    return { response: message(c, 403, M.accessDeniedTitle, M.accessDenied) };
  }
  if (context.client === null) {
    return { response: message(c, 400, M.unknownAppTitle, M.unknownApp) };
  }
  // A repeated client_id or redirect_uri leaves the callback unverified, so it is answered on the page.
  const redirectUri =
    params.repeated(["client_id", "redirect_uri"]) === undefined ? validateRedirect(context.client, get) : null;
  if (redirectUri === null) {
    return {
      response: message(c, 400, M.invalidRequestTitle, M.unregisteredRedirect),
    };
  }
  // The state is checked on its own first, so that every later error carries it back (RFC 6749 §4.1.2.1).
  const sentState = get("state");
  const stateOk = params.repeated(["state"]) === undefined && (sentState?.length ?? 0) <= MAX_STATE;
  const state = stateOk ? sentState : undefined;
  const repeated = params.repeated(AUTHORIZE_PARAMS);
  if (repeated !== undefined) {
    return {
      response: authorizationError(c, redirectUri, state, {
        error: "invalid_request",
        description: `The ${repeated} parameter is repeated.`,
        text: P.repeated(repeated),
      }),
    };
  }
  if (!stateOk) {
    return {
      response: authorizationError(c, redirectUri, undefined, {
        error: "invalid_request",
        description: "The state parameter is too long.",
        text: P.longState,
      }),
    };
  }
  const request = validate(context.client, redirectUri, state, get);
  if ("error" in request) {
    return { response: authorizationError(c, redirectUri, state, request) };
  }
  return { request, email: identity.email, firstParty: context.firstParty, domain: context.domain };
}

// The client and callback are verified by now, so the refusal goes back as access_denied with the state (RFC 6749
// §4.1.2.1).
const REFUSALS = {
  no_account: {
    description: "There is no account for this sign-in on this server.",
    title: M.noAccountTitle,
    text: M.noAccount,
  },
  suspended: { description: "This account has been suspended.", title: M.suspendedTitle, text: M.suspended },
  ambiguous: {
    description: "This sign-in matches more than one account on this server.",
    title: M.ambiguousAccountTitle,
    text: M.ambiguousAccount,
  },
};

function accountRefused(
  c: Context,
  request: AuthorizationRequest,
  status: keyof typeof REFUSALS,
): Response | Promise<Response> {
  const { description, title, text } = REFUSALS[status];
  return request.redirectUri === OOB_REDIRECT_URI
    ? message(c, 403, title, text)
    : authorizationError(c, request.redirectUri, request.state, { error: "access_denied", description, text });
}

// Account and invitation are read at once, so an identity without either costs no key generation. Under the env's
// MAINTENANCE, which the Store does not see (OPS-1), making an account is refused before the key is made.
async function createInvited(
  c: Context<AuthorizeEnv>,
  deps: AuthorizeDeps,
  email: string,
): Promise<{ status: LoginAccount["status"] } | "unavailable"> {
  const state = await storeCall(c, deps, (s, b) => s.signInState(b, { email }));
  if (state.status !== "invited") {
    return state;
  }
  const config = readConfig(c.env);
  if (!config.ok || config.config.MAINTENANCE !== "off") {
    return "unavailable";
  }
  const key = await generateWrappedKey(userKek(config.config), deps.keygen);
  return storeCall(c, deps, (s, b) => s.createInvitedAccount(b, { email, key, now: deps.now() }));
}

function redirectTo(uri: string, params: Record<string, string | undefined>): Response {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(name, value);
    }
  }
  return new Response(null, { status: 302, headers: { location: url.toString(), "cache-control": "no-store" } });
}

export function authorizeRoutes(deps: AuthorizeDeps): Hono<AuthorizeEnv> {
  const app = new Hono<AuthorizeEnv>();
  app.get(
    "/oauth/authorize",
    decidesHost(async (c) => {
      const query = readQuery(c.req.raw);
      if (!query.ok) {
        return message(c, 400, STRINGS.errors.invalidFormTitle, STRINGS.errors.invalidForm);
      }
      const checked = await check(c, deps, query.params);
      if ("response" in checked) {
        return checked.response;
      }
      const { request, email, firstParty, domain } = checked;
      const state = await storeCall(c, deps, (s, b) => s.signInState(b, { email }));
      if (state.status === "suspended" || state.status === "no_account" || state.status === "ambiguous") {
        return accountRefused(c, request, state.status);
      }
      const username = state.username;
      const fields: ConsentFields = {
        client_id: request.client.id,
        redirect_uri: request.redirectUri,
        scope: request.scopes.join(" "),
        state: request.state,
        code_challenge: request.codeChallenge ?? undefined,
        code_challenge_method: request.codeChallenge === null ? undefined : "S256",
      };
      return page(
        c,
        200,
        <ConsentPage
          appName={request.client.name}
          website={request.client.website}
          username={username}
          domain={domain}
          scopes={request.scopes}
          fields={fields}
          firstParty={firstParty}
        />,
        CONSENT_HEADERS,
      );
    }),
  );

  // The Origin before the body is read (WEB-1).
  app.post(
    "/oauth/authorize",
    decidesHost(async (c) => {
      // The decision form is only ever posted by the consent page of this origin.
      if (c.req.header("origin") !== new URL(c.req.url).origin) {
        return message(c, 403, M.invalidRequestTitle, M.foreignForm);
      }
      const form = await readParams(c.req.raw);
      if (!form.ok) {
        return message(c, 400, STRINGS.errors.invalidFormTitle, STRINGS.errors.invalidForm);
      }
      const params = form.params;
      const checked = await check(c, deps, params, { response_type: "code" });
      if ("response" in checked) {
        return checked.response;
      }
      const { request, email } = checked;
      const oob = request.redirectUri === OOB_REDIRECT_URI;
      if (params.get("decision") !== "approve") {
        return oob
          ? message(c, 403, M.deniedTitle, M.denied)
          : redirectTo(request.redirectUri, { error: "access_denied", state: request.state });
      }
      const code = deps.randomToken();
      const codeHash = await sha256Hex(code);
      const issue = () =>
        storeCall(c, deps, (s, b) =>
          s.issueCode(b, {
            email,
            clientId: request.client.id,
            redirectUri: request.redirectUri,
            scopes: request.scopes,
            codeChallenge: request.codeChallenge,
            codeHash,
            now: deps.now(),
          }),
        );
      let result: { status: IssueCodeResult["status"] } = await issue();
      if (result.status === "no_account") {
        const created = await createInvited(c, deps, email);
        if (created === "unavailable") {
          return maintenanceError();
        }
        result = created.status === "ok" ? await issue() : created;
      }
      switch (result.status) {
        case "ok":
          return oob
            ? page(c, 200, <CodePage code={code} />)
            : redirectTo(request.redirectUri, { code, state: request.state });
        case "no_account":
        case "suspended":
        case "ambiguous":
          return accountRefused(c, request, result.status);
        case "invalid_request":
          return message(c, 400, M.invalidRequestTitle, M.changed);
      }
    }),
  );
  return app;
}

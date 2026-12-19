import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pkceChallenge, sha256Hex, verifySecret } from "../src/security/tokens";
import { csrfToken } from "../src/web/session";
import worker from "../src/worker";
import { bearer, store, teardown } from "./harness";
import {
  ACCOUNT_ID,
  API_TOKEN,
  call,
  csrfOf,
  installOutbound,
  type Jar,
  ORIGIN,
  type Outbound,
  OWNER_EMAIL,
  SERVICE_TOKEN,
  signIn,
} from "./support";

const SETUP_TOKEN = "setup-token-of-at-least-32-characters";
const OOB = "urn:ietf:wg:oauth:2.0:oob";
const APP_REDIRECT = "kopjeapp://callback";

let outbound: Outbound;
let loginAud = "";
let adminAud = "";
let owner: Jar = new Map();

beforeAll(async () => {
  outbound = await installOutbound();
});

afterAll(teardown);

type Tokens = { access_token: string; scope: string; token_type: string; created_at: number };
type App = { id: string; client_id: string; client_secret: string; redirect_uris: string[]; scopes: string[] };

async function registerApp(scopes: string): Promise<App> {
  const response = await call("/api/v1/apps", {
    json: { client_name: "Test Client", redirect_uris: [APP_REDIRECT, OOB], scopes, website: "https://client.example" },
  });
  expect(response.status).toBe(200);
  return response.json<App>();
}

// Approves the consent form as `jar`'s account and returns the redirect or the code page.
async function approve(jar: Jar, app: App, fields: Record<string, string>, decision = "approve"): Promise<Response> {
  const session = jar.get("__Host-kopje_session");
  const csrf = session === undefined ? undefined : await csrfToken(session);
  return call("/oauth/authorize", {
    jar,
    form: { client_id: app.client_id, decision, ...(csrf === undefined ? {} : { csrf }), ...fields },
  });
}

function exchange(app: App, fields: Record<string, string>): Promise<Response> {
  return call("/oauth/token", {
    form: { client_id: app.client_id, client_secret: app.client_secret, grant_type: "authorization_code", ...fields },
  });
}

async function userToken(jar: Jar, app: App, scope: string): Promise<string> {
  const page = await approve(jar, app, { redirect_uri: OOB, scope });
  const code = /class="mono">([A-Za-z0-9_-]{43})</.exec(await page.text())?.[1] ?? "";
  const response = await exchange(app, { code, redirect_uri: OOB });
  expect(response.status).toBe(200);
  return (await response.json<Tokens>()).access_token;
}

describe("/setup wizard", () => {
  const jar: Jar = new Map();
  let csrf = "";

  it("answers for an install that is not set up", async () => {
    const instance = await call("/api/v2/instance");
    expect(await instance.json()).toMatchObject({
      domain: "kopje.test",
      title: "Kopje",
      registrations: { enabled: false, approval_required: false, message: null },
      contact: { account: null },
    });
    expect((await call("/login")).headers.get("location")).toBe("/setup");
    expect((await call("/setup")).headers.get("location")).toBe("/setup/login");
    expect((await call("/setup/checklist")).status).toBe(200);
    expect((await call("/admin/health")).status).toBe(403);
  });

  it("opens only with SETUP_TOKEN, from this origin, and keeps the token out of the browser", async () => {
    const wrong = await call("/setup/login", { jar, form: { token: "x".repeat(40) } });
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain("That is not the setup token.");
    expect((await call("/setup/login", { jar, form: { token: SETUP_TOKEN }, origin: null })).status).toBe(403);
    expect(jar.size).toBe(0);

    const opened = await call("/setup/login", { jar, form: { token: SETUP_TOKEN } });
    expect(opened.status).toBe(303);
    const cookie = opened.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-kopje_setup=[^;]+; Max-Age=3600; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    expect(cookie).not.toContain(SETUP_TOKEN);

    const page = await call("/setup", { jar });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("Set up Kopje");
    csrf = csrfOf(html);
    expect(csrf).not.toBe("");
  });

  it("confirms a public domain and refuses workers.dev, IP literals and forged forms", async () => {
    expect((await call("/setup/domain", { jar, form: { domain: "kopje.test" } })).status).toBe(403);
    const forged = await call("/setup/domain", {
      jar,
      form: { csrf, domain: "kopje.test" },
      origin: "https://evil.example",
    });
    expect(forged.status).toBe(403);

    const workersDev = "https://kopje.example.workers.dev";
    const refused = await call("/setup/domain", {
      jar,
      form: { csrf, domain: "kopje.example.workers.dev" },
      host: workersDev,
    });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("A workers.dev address cannot be used");
    const literal = await call("/setup/domain", {
      jar,
      form: { csrf, domain: "192.0.2.1" },
      host: "https://192.0.2.1",
    });
    expect(await literal.text()).toContain("An IP address cannot be the instance domain.");

    const early = await call("/setup/access", {
      jar,
      form: { csrf, team: "team", admin_email: OWNER_EMAIL, api_token: API_TOKEN },
    });
    expect(await early.text()).toContain("Confirm the domain first.");

    const confirmed = await call("/setup/domain", { jar, form: { csrf, domain: "kopje.test" } });
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("location")).toBe("/setup#step-access");
  });

  it("creates both Access applications with a token it does not keep", async () => {
    const form = {
      csrf,
      team: "team",
      admin_email: OWNER_EMAIL,
      service_token_client_id: SERVICE_TOKEN,
      mode: "reconcile",
    };
    const invalid = await call("/setup/access", { jar, form: { ...form, team: "not a team", api_token: API_TOKEN } });
    const invalidHtml = await invalid.text();
    expect(invalidHtml).toContain("Check these fields: team.");
    expect(invalidHtml).not.toContain('value="recreate"');
    expect(invalidHtml).toContain("<code>/login</code>, <code>/settings</code>, <code>/oauth/authorize</code>");

    const checklist = await (await call("/setup/checklist")).text();
    expect(checklist).toContain("Access: Service Tokens");
    expect(checklist).toContain("VAPID_JWK");
    expect(checklist).not.toContain("IMAGES_MONTHLY_TRANSFORMS");

    const savedTokens = outbound.serviceTokens;
    outbound.serviceTokens = [];
    const unreadable = await call("/setup/access", { jar, form: { ...form, api_token: API_TOKEN } });
    expect(await unreadable.text()).toContain("grant Access: Service Tokens, Read.");
    outbound.serviceTokens = savedTokens;

    const unknown = await call("/setup/access", {
      jar,
      form: { ...form, service_token_client_id: "other", api_token: API_TOKEN },
    });
    expect(await unknown.text()).toContain("No service token of this account has that client ID.");
    expect(outbound.apps).toHaveLength(0);

    const created = await call("/setup/access", { jar, form: { ...form, api_token: API_TOKEN } });
    expect(created.status).toBe(303);
    const [signInApp, adminApp] = outbound.apps;
    expect(signInApp?.body).toMatchObject({
      name: "Kopje sign-in (kopje.test)",
      type: "self_hosted",
      domain: "kopje.test/login",
      destinations: [
        { type: "public", uri: "kopje.test/login" },
        { type: "public", uri: "kopje.test/settings" },
        { type: "public", uri: "kopje.test/oauth/authorize" },
      ],
      policies: [{ decision: "allow", include: [{ email: { email: OWNER_EMAIL } }] }],
    });
    expect(adminApp?.body).toMatchObject({
      domain: "kopje.test/admin",
      policies: [
        { decision: "allow", include: [{ email: { email: OWNER_EMAIL } }] },
        { decision: "non_identity", include: [{ service_token: { token_id: "service-token-uuid" } }] },
      ],
    });
    const api = outbound.requests.filter((request) => request.url.startsWith("https://api.cloudflare.com/"));
    expect(api.every((request) => request.authorization === `Bearer ${API_TOKEN}`)).toBe(true);
    loginAud = signInApp?.aud ?? "";
    adminAud = adminApp?.aud ?? "";

    const draft = (await store().instance()).config.setup_draft_json ?? "";
    expect(draft).toContain(loginAud);
    expect(draft).toContain(ACCOUNT_ID);
    expect(draft).not.toContain(API_TOKEN);

    // A normal run with no record of an application of Kopje's name refuses; adopting takes it over.
    const { access: _, ...withoutAccess } = JSON.parse(draft) as Record<string, unknown>;
    await store().saveInstance({ setup_draft_json: JSON.stringify(withoutAccess) });
    const clash = await call("/setup/access", { jar, form: { ...form, api_token: API_TOKEN } });
    expect(await clash.text()).toContain("exists already. Choose the recovery option.");
    expect((await call("/setup/access", { jar, form: { ...form, mode: "adopt", api_token: API_TOKEN } })).status).toBe(
      303,
    );
    expect(outbound.apps).toHaveLength(2);
  });

  it("runs the Images, queue, cron and Bot Fight Mode checks without a 500", async () => {
    const images = await call("/setup/check/images", { jar, form: { csrf } });
    expect([200, 422]).toContain(images.status);
    expect(await images.text()).toMatch(/The Images binding (transformed|could not transform) a test image\./);

    const waiting = await call("/setup", { jar });
    expect(await waiting.text()).toContain("No probe has been received.");
    const sent = await call("/setup/check/queue", { jar, form: { csrf } });
    expect(await sent.text()).toContain("A probe was sent.");
    const acked: string[] = [];
    const message = (id: string, body: unknown) => ({ id, body, ack: () => acked.push(id) });
    const batch = { messages: [message("probe", { kind: "setup-probe", sentAt: Date.now() }), message("other", {})] };
    await worker.queue(batch as unknown as MessageBatch, env);
    expect(acked).toEqual(["probe", "other"]);

    await worker.scheduled({} as ScheduledController, env);
    const ran = await (await call("/setup", { jar })).text();
    expect(ran).toContain("The queue consumer received a probe at");
    expect(ran).toContain("The cron trigger ran at");

    const unchecked = await call("/setup/check/bot-fight", { jar, form: { csrf, api_token: "" } });
    expect(await unchecked.text()).toContain("Not checked.");
    const off = await call("/setup/check/bot-fight", { jar, form: { csrf, api_token: API_TOKEN } });
    expect(await off.text()).toContain("Bot Fight Mode is off.");
    outbound.fightMode = true;
    const on = await call("/setup/check/bot-fight", { jar, form: { csrf, api_token: API_TOKEN } });
    expect(on.status).toBe(422);
    expect(await on.text()).toContain("Bot Fight Mode is on");
  });

  it("creates the owner with a wrapped key and closes the wizard", async () => {
    const other = await call("/setup/admin", { jar, form: { csrf, username: "owner", email: "else@kopje.test" } });
    expect(other.status).toBe(422);
    const badName = await call("/setup/admin", { jar, form: { csrf, username: "no spaces", email: OWNER_EMAIL } });
    expect(await badName.text()).toContain("A username is 1 to 30 letters, digits or underscores.");

    const created = await call("/setup/admin", { jar, form: { csrf, username: "owner", email: OWNER_EMAIL } });
    expect(created.status).toBe(303);
    expect(jar.has("__Host-kopje_setup")).toBe(false);

    const { config, admin, members } = await store().instance();
    expect(config).toMatchObject({
      domain: "kopje.test",
      access_team_domain: "team.cloudflareaccess.com",
      access_account_id: ACCOUNT_ID,
      access_login_aud: loginAud,
      access_admin_aud: adminAud,
      service_token_client_id: SERVICE_TOKEN,
      setup_draft_json: null,
    });
    expect(admin).toMatchObject({
      username: "owner",
      email: OWNER_EMAIL,
      role: "owner",
      uri: `${ORIGIN}/ap/users/owner`,
    });
    expect(members).toEqual([OWNER_EMAIL]);
    const keys = await runInDurableObject(store(), (_, state) =>
      state.storage.sql.exec("SELECT wrapped_privkey, pubkey_pem FROM local_credentials").toArray(),
    );
    expect(keys[0]?.wrapped_privkey).toMatch(/^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(keys[0]?.pubkey_pem).toContain("-----BEGIN PUBLIC KEY-----");

    const done = await call("/setup", { jar });
    expect(await done.text()).toContain("Setup complete");
    expect((await call("/setup/login", { jar, form: { token: SETUP_TOKEN } })).headers.get("location")).toBe("/setup");
    const instance = await (
      await call("/api/v1/instance")
    ).json<{ contact_account: { acct: string }; stats: unknown }>();
    expect(instance.contact_account.acct).toBe("owner");
    expect(instance.stats).toMatchObject({ user_count: 1 });
  });
});

describe("Cloudflare Access sign-in, invitations and /admin", () => {
  const serviceAssertion = () => outbound.assertion(adminAud, { common_name: SERVICE_TOKEN, sub: "" });
  const admin = async (path: string, init: Parameters<typeof call>[1] = {}) =>
    call(path, { ...init, origin: null, headers: { "cf-access-jwt-assertion": await serviceAssertion() } });

  it("signs the owner in only with an assertion for the sign-in application", async () => {
    expect((await call("/login")).status).toBe(403);
    const wrongAud = await outbound.assertion(adminAud, { email: OWNER_EMAIL });
    expect((await call("/login", { headers: { "cf-access-jwt-assertion": wrongAud } })).status).toBe(403);
    const stranger = await outbound.assertion(loginAud, { email: "stranger@kopje.test" });
    expect((await call("/login", { headers: { "cf-access-jwt-assertion": stranger } })).status).toBe(403);

    const assertion = await outbound.assertion(loginAud, { email: "Owner@Kopje.test" });
    const response = await call("/login?return=%2Fsetup", {
      jar: owner,
      headers: { "cf-access-jwt-assertion": assertion },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/setup");
    expect(response.headers.get("set-cookie")).toMatch(
      /^__Host-kopje_session=[^;]+; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    const elsewhere = await call("/login?return=//evil.example/", {
      headers: { "cf-access-jwt-assertion": assertion },
    });
    expect(elsewhere.headers.get("location")).toBe("/settings");

    const sessions = await runInDurableObject(store(), (_, state) =>
      state.storage.sql.exec("SELECT token_hash FROM web_sessions").toArray(),
    );
    const token = owner.get("__Host-kopje_session") ?? "";
    expect(sessions.map((row) => row.token_hash)).toContain(await sha256Hex(token));
    expect(JSON.stringify(sessions)).not.toContain(token);
  });

  it("admits the admin's email or the service token to /admin, and nobody else", async () => {
    const asOwner = await outbound.assertion(adminAud, { email: OWNER_EMAIL });
    expect((await call("/admin/health", { headers: { "cf-access-jwt-assertion": asOwner } })).status).toBe(200);
    const health = await admin("/admin/health");
    expect(await health.json()).toMatchObject({ ok: true, schema: { status: "current", applied: ["0001_init"] } });

    const forLogin = await outbound.assertion(loginAud, { email: OWNER_EMAIL });
    expect((await call("/admin/health", { headers: { "cf-access-jwt-assertion": forLogin } })).status).toBe(403);
    const otherToken = await outbound.assertion(adminAud, { common_name: "other.access", sub: "" });
    expect((await call("/admin/invitations", { headers: { "cf-access-jwt-assertion": otherToken } })).status).toBe(403);
  });

  it("lists, adds and removes invitations", async () => {
    expect((await admin("/admin/invitations", { json: { email: "nope", username: "bob" } })).status).toBe(422);
    expect((await admin("/admin/invitations", { json: { email: OWNER_EMAIL, username: "second" } })).status).toBe(409);
    expect((await admin("/admin/invitations", { json: { email: "x@kopje.test", username: "Owner" } })).status).toBe(
      409,
    );

    expect((await admin("/admin/invitations", { json: { email: "Bob@Kopje.test", username: "bob" } })).status).toBe(
      201,
    );
    expect((await admin("/admin/invitations", { json: { email: "bob@kopje.test", username: "bobby" } })).status).toBe(
      409,
    );
    expect((await admin("/admin/invitations", { json: { email: "carol@kopje.test", username: "carol" } })).status).toBe(
      201,
    );
    const removed = await admin(`/admin/invitations/${encodeURIComponent("carol@kopje.test")}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    const listed = await (await admin("/admin/invitations")).json<{ email: string; username: string }[]>();
    expect(listed.map(({ email, username }) => ({ email, username }))).toEqual([
      { email: "bob@kopje.test", username: "bob" },
    ]);
  });

  it("makes an invited email an account at its first sign-in, consuming the invitation", async () => {
    const bob = await signIn(outbound, loginAud, "bob@kopje.test");
    expect(bob.has("__Host-kopje_session")).toBe(true);
    expect(await (await admin("/admin/invitations")).json()).toEqual([]);
    const account = await (
      await call("/api/v1/accounts/lookup?acct=bob@kopje.test")
    ).json<{ id: string; acct: string }>();
    expect(account.acct).toBe("bob");
    expect((await call(`/api/v1/accounts/${account.id}`)).status).toBe(200);
    expect((await call("/api/v1/accounts/lookup?acct=nobody")).status).toBe(404);
    expect((await store().instance()).members).toEqual([OWNER_EMAIL, "bob@kopje.test"]);
    expect((await signIn(outbound, loginAud, "bob@kopje.test")).has("__Host-kopje_session")).toBe(true);
    expect((await signIn(outbound, loginAud, "carol@kopje.test")).size).toBe(0);
  });

  it("shows the owner the instance status and updates the Access applications in place", async () => {
    expect(await (await call("/setup", { jar: await signIn(outbound, loginAud, "bob@kopje.test") })).text()).toContain(
      "Setup complete",
    );
    const html = await (await call("/setup", { jar: owner })).text();
    expect(html).toContain("Instance status");
    expect(html).toContain("@owner@kopje.test");
    const csrf = csrfOf(html);
    expect((await call("/setup/domain", { jar: owner, form: { csrf, domain: "kopje.test" } })).status).toBe(422);

    const updated = await call("/setup/access", { jar: owner, form: { csrf, team: "team", api_token: API_TOKEN } });
    expect(updated.status).toBe(303);
    expect(outbound.apps).toHaveLength(2);
    expect(outbound.apps[0]?.body.policies).toMatchObject([
      { include: [{ email: { email: OWNER_EMAIL } }, { email: { email: "bob@kopje.test" } }] },
    ]);
    expect(outbound.apps[1]?.body.policies).toHaveLength(1);
    const { config } = await store().instance();
    expect(config).toMatchObject({
      access_login_aud: loginAud,
      access_admin_aud: adminAud,
      service_token_client_id: null,
    });
    await store().saveInstance({ service_token_client_id: SERVICE_TOKEN });
  });
});

describe("OAuth 2.0 and the credential endpoints", () => {
  let app: App;

  it("publishes RFC 8414 metadata", async () => {
    const metadata = await (await call("/.well-known/oauth-authorization-server")).json();
    expect(metadata).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "client_credentials"],
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("registers apps from JSON and forms, keeping only the secret's digest", async () => {
    app = await registerApp("read write");
    expect(app).toMatchObject({ id: app.client_id, redirect_uris: [APP_REDIRECT, OOB], scopes: ["read", "write"] });
    expect(app).not.toHaveProperty("vapid_key");
    const stored = await store().oauthApp(app.client_id);
    expect(stored?.client_secret_hash).not.toBe(app.client_secret);
    expect(await verifySecret(app.client_secret, stored?.client_secret_hash ?? "")).toBe(true);
    expect(await verifySecret("wrong-secret", stored?.client_secret_hash ?? "")).toBe(false);

    const form = await call("/api/v1/apps", { form: { client_name: "Form app", redirect_uris: OOB }, origin: null });
    expect(await form.json()).toMatchObject({ name: "Form app", scopes: ["read"], redirect_uri: OOB, website: null });
    for (const invalid of [
      { redirect_uris: OOB },
      { client_name: "No redirect" },
      { client_name: "Script", redirect_uris: "javascript:alert(1)" },
      { client_name: "Scope", redirect_uris: OOB, scopes: "read everything" },
      { client_name: "Website", redirect_uris: OOB, website: "ftp://client.example" },
    ]) {
      expect((await call("/api/v1/apps", { json: invalid })).status).toBe(422);
    }
  });

  it("grants an app token that verifies the app and no account", async () => {
    const bad = await call("/oauth/token", {
      form: { client_id: app.client_id, client_secret: "wrong", grant_type: "client_credentials" },
    });
    expect(bad.status).toBe(401);
    const response = await call("/oauth/token", {
      json: {
        client_id: app.client_id,
        client_secret: app.client_secret,
        grant_type: "client_credentials",
        scope: "read",
      },
    });
    const tokens = await response.json<Tokens>();
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "read" });
    const basicAuth = `Basic ${btoa(`${app.client_id}:${app.client_secret}`)}`;
    const viaBasic = await call("/oauth/token", {
      headers: { authorization: basicAuth },
      form: { grant_type: "client_credentials", scope: "read" },
    });
    expect(viaBasic.status).toBe(200);
    const verified = await call("/api/v1/apps/verify_credentials", { headers: bearer({ token: tokens.access_token }) });
    expect(await verified.json()).toMatchObject({ name: "Test Client", website: "https://client.example" });
    expect((await call("/api/v1/apps/verify_credentials")).status).toBe(401);
    expect(
      (await call("/api/v1/accounts/verify_credentials", { headers: bearer({ token: tokens.access_token }) })).status,
    ).toBe(403);
    const beyond = await call("/oauth/token", {
      form: {
        client_id: app.client_id,
        client_secret: app.client_secret,
        grant_type: "client_credentials",
        scope: "push",
      },
    });
    expect(beyond.status).toBe(400);
  });

  it("sends a browser without a session to sign in and resumes the request afterwards", async () => {
    const query = new URLSearchParams({
      client_id: app.client_id,
      redirect_uri: APP_REDIRECT,
      response_type: "code",
      scope: "read",
      state: "s1",
    });
    const jar: Jar = new Map();
    const anonymous = await call(`/oauth/authorize?${query.toString()}`, { jar });
    expect(anonymous.headers.get("location")).toBe("/login?return=%2Foauth%2Fauthorize");
    const assertion = await outbound.assertion(loginAud, { email: OWNER_EMAIL });
    const signedIn = await call("/login?return=%2Foauth%2Fauthorize", {
      jar,
      headers: { "cf-access-jwt-assertion": assertion },
    });
    expect(signedIn.headers.get("location")).toBe("/oauth/authorize");
    const consent = await call("/oauth/authorize", { jar });
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-security-policy")).not.toContain("form-action");
    const html = await consent.text();
    expect(html).toContain("Test Client");
    expect(html).toContain("@owner@kopje.test");
    expect(html).toContain('name="state" value="s1"');
    expect(jar.has("__Host-kopje_login")).toBe(false);

    for (const change of [
      { client_id: "unknown" },
      { redirect_uri: "https://evil.example/" },
      { scope: "push" },
      { response_type: "token" },
    ]) {
      const refused = await call(
        `/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(query), ...change }).toString()}`,
        { jar: owner },
      );
      expect(refused.status).toBe(400);
      expect(refused.headers.get("location")).toBeNull();
    }
  });

  it("exchanges a code once, bound to its PKCE verifier, client and redirect URI", async () => {
    const verifier = "v".repeat(64);
    const pkce = { code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256" };
    const fields = { redirect_uri: APP_REDIRECT, scope: "read write", state: "s2", ...pkce };
    expect(await approve(owner, app, fields, "approve").then((r) => r.status)).toBe(302);
    expect(
      (
        await call("/oauth/authorize", {
          jar: owner,
          form: { client_id: app.client_id, ...fields },
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect((await approve(new Map(), app, fields)).status).toBe(403);
    expect((await approve(owner, app, { ...fields, csrf: "forged-csrf-token" })).status).toBe(403);
    expect((await approve(owner, app, { ...fields, code_challenge_method: "plain" })).status).toBe(400);

    const codeOf = async () => {
      const location = new URL((await approve(owner, app, fields)).headers.get("location") ?? "");
      expect(`${location.protocol}//${location.host}`).toBe(APP_REDIRECT);
      expect(location.searchParams.get("state")).toBe("s2");
      return location.searchParams.get("code") ?? "";
    };
    const burned = await codeOf();
    const wrong = await exchange(app, { code: burned, redirect_uri: APP_REDIRECT, code_verifier: "w".repeat(64) });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });
    expect((await exchange(app, { code: burned, redirect_uri: APP_REDIRECT, code_verifier: verifier })).status).toBe(
      400,
    );
    expect((await exchange(app, { code: await codeOf(), redirect_uri: OOB, code_verifier: verifier })).status).toBe(
      400,
    );
    expect((await exchange(app, { code: await codeOf(), redirect_uri: APP_REDIRECT })).status).toBe(400);

    const code = await codeOf();
    const granted = await exchange(app, { code, redirect_uri: APP_REDIRECT, code_verifier: verifier });
    expect(granted.status).toBe(200);
    expect(granted.headers.get("cache-control")).toBe("no-store");
    const tokens = await granted.json<Tokens>();
    expect(tokens.scope).toBe("read write");
    expect((await exchange(app, { code, redirect_uri: APP_REDIRECT, code_verifier: verifier })).status).toBe(400);

    const rows = await runInDurableObject(store(), (_, state) => ({
      tokens: state.storage.sql.exec("SELECT token_hash FROM oauth_tokens").toArray(),
      codes: state.storage.sql.exec("SELECT code_hash FROM oauth_codes").toArray(),
    }));
    expect(rows.tokens.map((row) => row.token_hash)).toContain(await sha256Hex(tokens.access_token));
    expect(JSON.stringify(rows)).not.toContain(tokens.access_token);

    const denied = new URL((await approve(owner, app, fields, "deny")).headers.get("location") ?? "");
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("code")).toBeNull();
    expect(await (await approve(owner, app, { redirect_uri: OOB, scope: "read" }, "deny")).text()).toContain(
      "Sign-in cancelled",
    );
  });

  it("reads and updates the token's account within its scopes", async () => {
    const reader = await userToken(owner, app, "read");
    const writer = await userToken(owner, app, "read write");
    expect((await call("/api/v1/accounts/verify_credentials")).status).toBe(401);
    const account = await (
      await call("/api/v1/accounts/verify_credentials", { headers: bearer({ token: reader }) })
    ).json();
    expect(account).toMatchObject({
      username: "owner",
      acct: "owner",
      url: `${ORIGIN}/@owner`,
      avatar: `${ORIGIN}/assets/avatar.jpg`,
      source: { privacy: "public", note: "", fields: [] },
      role: { name: "Owner" },
    });

    const update = { display_name: "The Owner", note: "Hello <b>there</b>\nsecond line\n\nnext", locked: true };
    const refused = await call("/api/v1/accounts/update_credentials", {
      method: "PATCH",
      json: update,
      headers: bearer({ token: reader }),
    });
    expect(refused.status).toBe(403);
    const saved = await call("/api/v1/accounts/update_credentials", {
      method: "PATCH",
      headers: bearer({ token: writer }),
      json: {
        ...update,
        bot: true,
        source: { privacy: "private", sensitive: true, language: "en", quote_policy: "followers" },
        fields_attributes: [
          { name: "Site", value: "https://site.example/" },
          { name: "", value: "" },
          { name: "Pronouns", value: "they" },
        ],
      },
    });
    expect(await saved.json()).toMatchObject({
      display_name: "The Owner",
      note: "<p>Hello &lt;b&gt;there&lt;/b&gt;<br>second line</p><p>next</p>",
      locked: true,
      bot: true,
      fields: [
        {
          name: "Site",
          value: '<a href="https://site.example/" rel="me nofollow noopener" target="_blank">https://site.example/</a>',
        },
        { name: "Pronouns", value: "they" },
      ],
      source: { privacy: "private", sensitive: true, language: "en", quote_policy: "followers", note: update.note },
    });
    const form = await call("/api/v1/accounts/update_credentials", {
      method: "PATCH",
      headers: bearer({ token: writer }),
      form: { "fields_attributes[0][name]": "Only", "fields_attributes[0][value]": "one", bot: "false" },
      origin: null,
    });
    expect(await form.json()).toMatchObject({
      bot: false,
      display_name: "The Owner",
      source: { fields: [{ name: "Only", value: "one" }] },
    });

    for (const invalid of [
      { display_name: "x".repeat(41) },
      { note: "x".repeat(501) },
      { source: { privacy: "everyone" } },
    ]) {
      const response = await call("/api/v1/accounts/update_credentials", {
        method: "PATCH",
        json: invalid,
        headers: bearer({ token: writer }),
      });
      expect(response.status).toBe(422);
    }
    const links = await call("/api/v1/accounts/update_credentials", {
      method: "PATCH",
      headers: bearer({ token: writer }),
      json: { note: `${"x".repeat(470)} https://example.com/${"p".repeat(100)}` },
    });
    expect(links.status).toBe(200);

    const revoke = (token: string, secret: string) =>
      call("/oauth/revoke", { form: { client_id: app.client_id, client_secret: secret, token } });
    expect((await revoke(reader, "wrong")).status).toBe(403);
    expect((await revoke(reader, app.client_secret)).status).toBe(200);
    expect((await call("/api/v1/accounts/verify_credentials", { headers: bearer({ token: reader }) })).status).toBe(
      401,
    );
    expect((await call("/api/v1/accounts/verify_credentials", { headers: bearer({ token: writer }) })).status).toBe(
      200,
    );
  });
});

describe("/settings, sessions and the public pages", () => {
  let csrf = "";

  it("shows settings to a session and sends anyone else to sign in", async () => {
    expect((await call("/settings")).headers.get("location")).toBe("/login?return=%2Fsettings");
    const page = await call("/settings", { jar: owner });
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain('value="The Owner"');
    expect(html).toContain("Test Client");
    csrf = csrfOf(html);
  });

  it("saves the profile only from this origin with the session's token", async () => {
    const form = {
      display_name: "Owner of Kopje",
      note: "A bio.\r\nSecond line.",
      locked: "false",
      "source[privacy]": "unlisted",
    };
    expect((await call("/settings/profile", { jar: owner, form })).status).toBe(403);
    expect((await call("/settings/profile", { jar: owner, form: { ...form, csrf: "wrong" } })).status).toBe(403);
    expect(
      (await call("/settings/profile", { jar: owner, form: { ...form, csrf }, origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await call("/settings/profile", { form: { ...form, csrf } })).status).toBe(403);

    const saved = await call("/settings/profile", { jar: owner, form: { ...form, csrf } });
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/settings?notice=saved");
    const html = await (await call("/settings?notice=saved", { jar: owner })).text();
    expect(html).toContain("Your profile has been saved.");
    expect(html).toContain('value="Owner of Kopje"');
    expect(await store().account("username", "OWNER")).toMatchObject({
      bio_raw: "A bio.\nSecond line.",
      bio_html: "<p>A bio.<br>Second line.</p>",
      locked: 0,
      default_privacy: "unlisted",
    });

    const described = await call("/settings/profile", {
      jar: owner,
      form: { csrf, avatar_description: "A klipspringer" },
    });
    expect(described.status).toBe(303);
    const long = await call("/settings/profile", { jar: owner, form: { csrf, display_name: "x".repeat(41) } });
    expect(long.status).toBe(422);
    const problems = await long.text();
    expect(problems).toContain("Display name is too long (maximum is 40 characters)");
    expect(problems).toContain('value="Owner of Kopje"');
    expect((await store().account("username", "owner"))?.avatar_description).toBe("A klipspringer");
  });

  it("revokes an app's tokens and signs out the other sessions", async () => {
    const app = await registerApp("read");
    const token = await userToken(owner, app, "read");
    const revoked = await call("/settings/authorizations/revoke", {
      jar: owner,
      form: { csrf, client_id: app.client_id },
    });
    expect(revoked.headers.get("location")).toBe("/settings?notice=revoked");
    expect((await call("/api/v1/accounts/verify_credentials", { headers: bearer({ token: token }) })).status).toBe(401);

    const other = await signIn(outbound, loginAud, OWNER_EMAIL);
    expect(await (await call("/settings", { jar: owner })).text()).toMatch(/other web sessions? (is|are) active\./);
    const signedOut = await call("/settings/sessions/revoke", { jar: owner, form: { csrf } });
    expect(signedOut.headers.get("location")).toBe("/settings?notice=sessions");
    expect((await call("/settings", { jar: other })).status).toBe(302);
    expect((await call("/settings", { jar: owner })).status).toBe(200);

    expect((await call("/logout", { jar: owner, form: {} })).status).toBe(403);
    const out = await call("/logout", { jar: owner, form: { csrf } });
    expect(await out.text()).toContain("Signed out");
    expect(owner.has("__Host-kopje_session")).toBe(false);
    owner = await signIn(outbound, loginAud, OWNER_EMAIL);
  });

  it("serves /about and the operator's documents once written", async () => {
    const about = await call("/about");
    expect(about.status).toBe(200);
    expect(about.headers.get("cache-control")).toBe("public, max-age=60");
    const html = await about.text();
    expect(html).toContain("<h1>Kopje</h1>");
    expect(html).toContain("@owner@kopje.test");
    expect((await call("/")).headers.get("location")).toBe("/about");

    expect((await call("/privacy-policy")).status).toBe(404);
    expect((await call("/terms-of-service")).status).toBe(404);
    await store().saveInstance({
      title: "Kopje Test",
      short_description: "A small server.",
      privacy_policy_html: "<p>We keep little.</p><script>alert(1)</script>",
      privacy_updated_at: Date.parse("2026-11-01T00:00:00Z"),
      terms_html: "<h2>Terms</h2><p>Be kind.</p>",
      terms_effective_date: "2026-12-01",
      rules_json: JSON.stringify([{ id: "1", text: "Be kind.", hint: "", translations: {} }]),
    });
    const privacy = await (await call("/privacy-policy")).text();
    expect(privacy).toContain("<p>We keep little.</p>");
    expect(privacy).not.toContain("<script>alert");
    expect(await (await call("/terms-of-service")).text()).toContain("Dec 1, 2026");
    const titled = await (await call("/about")).text();
    expect(titled).toContain("<h1>Kopje Test</h1>");
    expect(titled).toContain("Be kind.");
    const instance = await (await call("/api/v2/instance")).json();
    expect(instance).toMatchObject({
      title: "Kopje Test",
      description: "A small server.",
      rules: [{ id: "1", text: "Be kind." }],
      contact: { account: { username: "owner" } },
      configuration: { accounts: { max_profile_fields: 4, max_display_name_length: 40, max_note_length: 500 } },
    });
  });
});

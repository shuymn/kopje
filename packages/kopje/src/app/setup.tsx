import type { Context, Hono } from "hono";

import type { InstanceRow, InstanceState } from "../core/model";
import { coreStore } from "../db/core-store";
import { EMAIL_SHAPE, NEW_USERNAME } from "../mastodon/types";
import { clientIp, publicShapeViolation } from "../platform/http-url";
import { wrappedKey } from "../security/key-wrap";
import { constantTimeEqual, randomToken, sha256Hex } from "../security/tokens";
import { instant } from "../web/format";
import { PRIVATE_HEADERS } from "../web/headers";
import { csrfMatches, csrfToken, sameOrigin, SETUP_COOKIE, SETUP_CSRF_CONTEXT } from "../web/session";
import {
  type CheckResult,
  ChecklistPage,
  SetupDonePage,
  SetupLoginPage,
  SetupPage,
  type SetupStep,
} from "../web/setup-pages";
import type { AccessDraft, SetupView } from "../web/types";
import { clearHostCookie, formOf, hostCookie, message, page, sessionOf, setHostCookie, type Web } from "./context";
import { type AccessMode, type AccessRequest, botFightMode, reconcileAccess, SetupProblem } from "./setup-cloudflare";

// The /setup wizard. Until the admin exists it is opened by SETUP_TOKEN, held as a session of its own; afterwards only
// the signed-in owner sees it, to run the checks again and update the Access applications.

const SETUP_SESSION_S = 60 * 60;
const CRON_STALE_MS = 15 * 60 * 1000;
const TEAM_SUFFIX = ".cloudflareaccess.com";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Draft = { session?: string; expires?: number; domain?: string; access?: AccessDraft };

type Setup = { state: InstanceState; draft: Draft; auth: { mode: "setup" | "admin"; secret: string } | null };

type Results = Partial<Record<SetupStep, CheckResult>>;

const fail = (text: string): CheckResult => ({ status: "fail", text });

async function setupOf(c: Context<Web>): Promise<Setup> {
  const state = await coreStore(c.env).instance();
  const draft = JSON.parse(state.config.setup_draft_json ?? "{}") as Draft;
  if (state.config.admin_account_id !== null) {
    const session = await sessionOf(c);
    const owner = session !== null && session.account.role === "owner";
    return { state, draft, auth: owner ? { mode: "admin", secret: session.token } : null };
  }
  const secret = hostCookie(c, SETUP_COOKIE);
  const open =
    secret !== undefined &&
    draft.session !== undefined &&
    (draft.expires ?? 0) > Date.now() &&
    constantTimeEqual(await sha256Hex(secret), draft.session);
  return { state, draft, auth: open ? { mode: "setup", secret } : null };
}

async function saveDraft(c: Context<Web>, draft: Draft): Promise<void> {
  await coreStore(c.env).saveInstance({ setup_draft_json: JSON.stringify(draft) });
}

function hostProblem(host: string): string | null {
  const url = new URL(`https://${host}`);
  const violation = publicShapeViolation(url);
  if (violation !== null || url.port !== "") {
    return violation === "ip-literal"
      ? "An IP address cannot be the instance domain."
      : "The instance domain must be a public host name on the default port.";
  }
  return url.hostname.endsWith(".workers.dev")
    ? "A workers.dev address cannot be used: Access cannot protect paths there. Add a custom domain."
    : null;
}

function accessColumns(access: AccessDraft): Partial<InstanceRow> {
  return {
    access_team_domain: `${access.teamDomain}${TEAM_SUFFIX}`,
    access_account_id: access.accountId,
    access_login_aud: access.signInAud,
    access_admin_aud: access.adminAud,
    service_token_client_id: access.serviceTokenClientId,
  };
}

function storedAccess({ config, admin }: InstanceState): AccessDraft | null {
  return config.access_team_domain === null
    ? null
    : {
        teamDomain: config.access_team_domain.replace(TEAM_SUFFIX, ""),
        accountId: config.access_account_id ?? "",
        signInAud: config.access_login_aud ?? "",
        adminAud: config.access_admin_aud ?? "",
        adminEmail: admin?.email ?? "",
        serviceTokenClientId: config.service_token_client_id,
      };
}

function runtimeChecks(config: InstanceRow): { queue: CheckResult; cron: CheckResult } {
  const at = (time: number) => instant(new Date(time).toISOString());
  const probe = config.last_queue_probe_at;
  const cron = config.last_cron_at;
  return {
    queue:
      probe === null
        ? { status: "warn", text: "No probe has been received.", hint: "Send one, then reload." }
        : { status: "pass", text: `The queue consumer received a probe at ${at(probe)}.` },
    cron:
      cron === null
        ? { status: "warn", text: "The cron trigger has not run yet.", hint: "It runs every five minutes." }
        : Date.now() - cron > CRON_STALE_MS
          ? fail(`The cron trigger last ran at ${at(cron)}.`)
          : { status: "pass", text: `The cron trigger ran at ${at(cron)}.` },
  };
}

function viewOf({ state, draft, auth }: Setup): { access: AccessDraft | null; view: SetupView } {
  const admin = auth?.mode === "admin";
  const access = admin ? storedAccess(state) : (draft.access ?? null);
  const config = {
    domain: state.config.domain,
    teamDomain: access?.teamDomain ?? null,
    adminEmail: state.admin?.email ?? null,
    adminUsername: state.admin?.username ?? null,
    serviceTokenClientId: access?.serviceTokenClientId ?? null,
  };
  const view = {
    bootstrapped: admin,
    authorized: true,
    draft: { domain: draft.domain ?? null, access, accessRevision: null, accessReady: access !== null },
    config: admin ? config : null,
    access: null,
    probe: null,
    images: null,
    cronLastRun: state.config.last_cron_at,
  };
  return { access, view };
}

async function render(c: Context<Web>, setup: Setup, results: Results = {}) {
  const admin = setup.auth?.mode === "admin";
  const { access, view } = viewOf(setup);
  const host = new URL(c.req.url).host;
  const failed = Object.values(results).some((result) => result.status === "fail");
  return page(
    c,
    <SetupPage
      mode={admin ? "admin" : "setup"}
      host={host}
      hostProblem={admin ? null : hostProblem(host)}
      csrf={await csrfToken(setup.auth?.secret ?? "", SETUP_CSRF_CONTEXT)}
      view={view}
      results={results}
      {...runtimeChecks(setup.state.config)}
      images={undefined}
      accessState={access === null ? undefined : { status: "pass", text: "Both Access applications are in place." }}
    />,
    failed ? 422 : 200,
    PRIVATE_HEADERS,
  );
}

type SetupPost = Setup & { auth: NonNullable<Setup["auth"]>; form: Record<string, string>; host: string };

async function setupPost(c: Context<Web>): Promise<SetupPost | Response> {
  const [setup, form] = await Promise.all([setupOf(c), formOf(c)]);
  const { auth } = setup;
  if (auth === null || !sameOrigin(c.req.raw) || !(await csrfMatches(auth.secret, form.csrf, SETUP_CSRF_CONTEXT))) {
    return message(c, "forbidden");
  }
  return { ...setup, auth, form, host: new URL(c.req.url).host };
}

const MODES: readonly string[] = ["adopt", "recreate"];
const ACCESS_FIELDS = {
  team: /^[a-z0-9-]{1,63}$/,
  account_id: /^(?:[0-9a-f]{32})?$/,
  admin_email: EMAIL_SHAPE,
  service_token_client_id: /^[A-Za-z0-9._-]{0,100}$/,
  api_token: /^\S{1,200}$/,
};

function accessRequest(post: SetupPost, members: string[]): AccessRequest | string {
  const { form, state, draft } = post;
  const admin = post.auth.mode === "admin";
  const domain = (admin ? state.config.domain : draft.domain) ?? null;
  const previous = admin ? storedAccess(state) : (draft.access ?? null);
  const field = (name: string) => (form[name] ?? "").trim();
  const values = {
    team: field("team")
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\.cloudflareaccess\.com\/?$/, ""),
    account_id: field("account_id").toLowerCase(),
    admin_email: admin ? (state.admin?.email ?? "") : field("admin_email").toLowerCase(),
    service_token_client_id: field("service_token_client_id"),
    api_token: field("api_token"),
  };
  if (domain === null || (!admin && domain !== post.host)) {
    return "Confirm the domain first.";
  }
  const invalid = Object.entries(ACCESS_FIELDS).filter(
    ([name, shape]) => !shape.test(values[name as keyof typeof values]),
  );
  if (invalid.length > 0) {
    return `Check these fields: ${invalid.map(([name]) => name.replaceAll("_", " ")).join(", ")}.`;
  }
  return {
    token: values.api_token,
    domain,
    team: values.team,
    accountId: values.account_id,
    adminEmail: values.admin_email,
    serviceTokenClientId: values.service_token_client_id === "" ? null : values.service_token_client_id,
    mode: MODES.includes(field("mode")) ? (field("mode") as AccessMode) : "reconcile",
    known: previous === null ? null : { signInAud: previous.signInAud, adminAud: previous.adminAud },
    members: [...new Set([values.admin_email, ...members])],
  };
}

async function imagesCheck(env: Env): Promise<CheckResult> {
  try {
    const bytes = Uint8Array.from(atob(PIXEL), (char) => char.charCodeAt(0));
    const output = await env.IMAGES.input(new Blob([bytes]).stream() as ReadableStream<Uint8Array>)
      .transform({ width: 1 })
      .output({ format: "image/png" });
    await output.response().body?.cancel();
    return { status: "pass", text: "The Images binding transformed a test image." };
  } catch (error) {
    const hint = error instanceof Error ? error.message : "Unknown error";
    return { status: "fail", text: "The Images binding could not transform a test image.", hint };
  }
}

async function botFightCheck(token: string, domain: string): Promise<CheckResult> {
  if (token === "") {
    return { status: "warn", text: "Not checked.", hint: "Enter an API token, or look under Security, Bots." };
  }
  try {
    return (await botFightMode(token, domain))
      ? fail("Bot Fight Mode is on: it blocks federation. Turn it off for this zone.")
      : { status: "pass", text: "Bot Fight Mode is off." };
  } catch (error) {
    if (error instanceof SetupProblem) {
      return fail(error.message);
    }
    throw error;
  }
}

function registerSession(app: Hono<Web>): void {
  app.get("/setup", async (c) => {
    const setup = await setupOf(c);
    if (setup.auth !== null) {
      return render(c, setup);
    }
    return setup.state.config.admin_account_id === null
      ? c.redirect("/setup/login", 302)
      : page(c, <SetupDonePage />, 200, PRIVATE_HEADERS);
  });

  app.get("/setup/checklist", (c) => page(c, <ChecklistPage />, 200, PRIVATE_HEADERS));

  app.get("/setup/login", async (c) => {
    const { config } = await coreStore(c.env).instance();
    return config.admin_account_id === null
      ? page(c, <SetupLoginPage problem={null} />, 200, PRIVATE_HEADERS)
      : c.redirect("/setup", 302);
  });

  app.post("/setup/login", async (c) => {
    const [{ state, draft }, form] = await Promise.all([setupOf(c), formOf(c)]);
    if (state.config.admin_account_id !== null) {
      return c.redirect("/setup", 303);
    }
    const expected = c.env.SETUP_TOKEN ?? "";
    const problem = !sameOrigin(c.req.raw)
      ? "The form was not submitted from this server."
      : !(await c.env.LOGIN_LIMIT.limit({ key: clientIp(c.req.raw) })).success
        ? "Too many attempts. Try again in a minute."
        : expected.length < 32
          ? "Set the SETUP_TOKEN secret (at least 32 characters) first."
          : constantTimeEqual(form.token ?? "", expected)
            ? null
            : "That is not the setup token.";
    if (problem !== null) {
      return page(c, <SetupLoginPage problem={problem} />, 403, PRIVATE_HEADERS);
    }
    const secret = randomToken();
    await saveDraft(c, { ...draft, session: await sha256Hex(secret), expires: Date.now() + SETUP_SESSION_S * 1000 });
    setHostCookie(c, SETUP_COOKIE, secret, SETUP_SESSION_S, "Strict");
    return c.redirect("/setup", 303);
  });

  app.post("/setup/logout", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    if (post.auth.mode === "setup") {
      const { session: _, expires: __, ...kept } = post.draft;
      await saveDraft(c, kept);
      clearHostCookie(c, SETUP_COOKIE);
    }
    return c.redirect("/setup", 303);
  });
}

function registerSteps(app: Hono<Web>): void {
  app.post("/setup/domain", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    const problem =
      post.auth.mode === "admin"
        ? "The domain cannot be changed."
        : (hostProblem(post.host) ?? (post.form.domain === post.host ? null : "Open /setup on the domain to use."));
    if (problem !== null) {
      return render(c, post, { domain: fail(problem) });
    }
    await saveDraft(c, { ...post.draft, domain: post.host });
    return c.redirect("/setup#step-access", 303);
  });

  app.post("/setup/access", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    const store = coreStore(c.env);
    const invited = (await store.invitations()).invitations.map((invitation) => invitation.email);
    const request = accessRequest(post, [...post.state.members, ...invited]);
    if (typeof request === "string") {
      return render(c, post, { access: fail(request) });
    }
    let access: AccessDraft;
    try {
      access = await reconcileAccess(request);
    } catch (error) {
      if (error instanceof SetupProblem) {
        return render(c, post, { access: fail(error.message) });
      }
      throw error;
    }
    await (post.auth.mode === "admin"
      ? store.saveInstance(accessColumns(access))
      : saveDraft(c, { ...post.draft, access }));
    return c.redirect("/setup#step-access", 303);
  });

  app.post("/setup/admin", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    const { draft, form, host } = post;
    const username = (form.username ?? "").trim();
    const email = (form.email ?? "").trim().toLowerCase();
    const kek = c.env.USER_KEK ?? "";
    const problem =
      post.auth.mode === "admin" || draft.domain !== host || draft.access === undefined
        ? "Confirm the domain and set up the Access applications first."
        : kek === ""
          ? "Set the USER_KEK secret first: it wraps the account's signing key."
          : !NEW_USERNAME.test(username)
            ? "A username is 1 to 30 letters, digits or underscores."
            : email === draft.access.adminEmail
              ? null
              : "The email must be the admin's email that Access admits (step 2).";
    if (problem !== null || draft.access === undefined) {
      return render(c, post, { admin: fail(problem ?? "") });
    }
    const owner = { username, email, ...(await wrappedKey(kek)) };
    await coreStore(c.env).bootstrap(host, accessColumns(draft.access), owner);
    clearHostCookie(c, SETUP_COOKIE);
    return c.redirect("/setup", 303);
  });
}

function registerChecks(app: Hono<Web>): void {
  app.post("/setup/check/images", async (c) => {
    const post = await setupPost(c);
    return post instanceof Response ? post : render(c, post, { images: await imagesCheck(c.env) });
  });

  app.post("/setup/check/queue", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    await c.env.QUEUE.send({ kind: "setup-probe", sentAt: Date.now() });
    const queue: CheckResult = { status: "warn", text: "A probe was sent.", hint: "Reload after a few seconds." };
    return render(c, post, { queue });
  });

  app.post("/setup/check/bot-fight", async (c) => {
    const post = await setupPost(c);
    if (post instanceof Response) {
      return post;
    }
    const domain = post.state.config.domain ?? post.host;
    return render(c, post, { bot: await botFightCheck((post.form.api_token ?? "").trim(), domain) });
  });
}

export function registerSetupRoutes(app: Hono<Web>): void {
  registerSession(app);
  registerSteps(app);
  registerChecks(app);
}

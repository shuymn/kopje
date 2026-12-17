import type { FC } from "hono/jsx";

import { Alert, type AlertStatus, BackLink, Card, Csrf } from "./components/basics";
import { Layout } from "./components/layout";
import type { AccessDraft, SetupView } from "./types";

// The /setup wizard's pages: server-rendered, no script. The Cloudflare API token field is never filled in.

type CheckStatus = "pass" | "warn" | "fail";

export type CheckResult = { status: CheckStatus; text: string; hint?: string };

export type SetupStep = "domain" | "access" | "images" | "queue" | "bot" | "admin";

const STATUS_LABEL: Record<CheckStatus, string> = { pass: "Pass", warn: "Warning", fail: "Fail" };
const ALERT_STATUS: Record<CheckStatus, AlertStatus> = { pass: "ok", warn: "warn", fail: "fail" };

const Chip: FC<{ status: CheckStatus | null }> = ({ status }) => (
  <span class={`chip ${status === null ? "none" : ALERT_STATUS[status]}`}>
    {status === null ? "Not run" : STATUS_LABEL[status]}
  </span>
);

const ORDER: CheckStatus[] = ["pass", "warn", "fail"];

function worst(a: CheckResult, b: CheckResult): CheckResult {
  return ORDER.indexOf(b.status) > ORDER.indexOf(a.status) ? b : a;
}

const Result: FC<{ result: CheckResult | undefined }> = ({ result }) =>
  result === undefined ? null : (
    <Alert status={ALERT_STATUS[result.status]} title={STATUS_LABEL[result.status]}>
      <p>{result.text}</p>
      {result.hint === undefined ? null : <p>{result.hint}</p>}
    </Alert>
  );

const Checklist: FC = () => (
  <p>
    Some steps cannot be done from here: see the <a href="/setup/checklist">checklist of manual steps</a>.
  </p>
);

export const SetupLoginPage: FC<{ problem: string | null }> = ({ problem }) => (
  <Layout title="Set up Kopje" chrome={null}>
    <h1>Set up Kopje</h1>
    <Card as="section" class="pad">
      <p>
        Enter the setup token (the <code>SETUP_TOKEN</code> secret of this Worker) to start.
      </p>
      {problem === null ? null : <Alert status="fail" title={problem} />}
      <form method="post" action="/setup/login">
        <label>
          Setup token
          <input type="password" name="token" autocomplete="off" required />
        </label>
        <button type="submit" class="primary">
          Continue
        </button>
      </form>
      <Checklist />
    </Card>
  </Layout>
);

export const SetupDonePage: FC = () => (
  <Layout title="Setup complete" chrome={null}>
    <h1>Setup complete</h1>
    <Card as="section" class="pad">
      <p>
        This server is set up. The setup token no longer changes anything; you can remove the <code>SETUP_TOKEN</code>{" "}
        secret. The admin can sign in to see the status, run the checks again and update the Access applications.
      </p>
      <p>
        <a class="btn primary" href="/login?return=%2Fsetup">
          Sign in as the admin
        </a>
      </p>
    </Card>
  </Layout>
);

export type SetupPageProps = {
  mode: "setup" | "admin";
  host: string;
  hostProblem: string | null;
  csrf: string;
  view: SetupView;
  results: Partial<Record<SetupStep, CheckResult>>;
  queue: CheckResult;
  cron: CheckResult;
  images: CheckResult | undefined;
  accessState: CheckResult | undefined;
};

const PERMISSIONS = (
  <ul class="list">
    <li>
      Account, <em>Access: Apps and Policies</em>, Edit (required)
    </li>
    <li>
      Account, <em>Access: Organizations, Identity Providers, and Groups</em>, Read (required: checks that the team is
      this account's)
    </li>
    <li>
      Account, <em>Access: Service Tokens</em>, Read (only with a service token client ID)
    </li>
    <li>
      Account, <em>Account Settings</em>, Read (only to find the account when no account ID is entered)
    </li>
  </ul>
);

type StepCtx = {
  admin: boolean;
  confirmed: boolean;
  csrf: string;
  fields: ReturnType<typeof resolveAdminFields>;
  access: AccessDraft | null;
};

const DomainSection: FC<{
  ctx: StepCtx;
  host: string;
  hostProblem: string | null;
  domainResult: CheckResult | undefined;
  primaryClass: string | undefined;
}> = ({ ctx: { admin, confirmed, csrf, fields }, host, hostProblem, domainResult, primaryClass }) => {
  const alertResult =
    domainResult?.status === "pass"
      ? undefined
      : (domainResult ?? (hostProblem === null ? undefined : { status: "fail", text: hostProblem }));
  return (
    <li class="stack" id="step-domain">
      <h2>Domain</h2>
      <div class="card pad">
        {admin ? (
          <p>
            The instance domain is <strong>{fields.domain ?? ""}</strong>. It cannot be changed.
          </p>
        ) : (
          <>
            <p>
              Kopje serves this server at <strong>{host}</strong>. Actor ids are made from it, so it cannot be changed
              after setup.
            </p>
            {confirmed ? (
              <dl class="fields">
                <div>
                  <dt>Confirmed</dt>
                  <dd>{host}</dd>
                </div>
              </dl>
            ) : (
              <p class="hint">Not confirmed yet.</p>
            )}
            <Result result={alertResult} />
            {hostProblem === null ? (
              <form method="post" action="/setup/domain">
                <Csrf token={csrf} />
                <input type="hidden" name="domain" value={host} />
                <button type="submit" class={primaryClass}>
                  Use {host}
                </button>
              </form>
            ) : null}
          </>
        )}
      </div>
    </li>
  );
};

const AccessForm: FC<{ ctx: StepCtx; primaryClass: string | undefined }> = ({
  ctx: { admin, csrf, fields, access },
  primaryClass,
}) => (
  <form method="post" action="/setup/access">
    <Csrf token={csrf} />
    <label>
      <span>
        Zero Trust team name (the <em>team</em> of team.cloudflareaccess.com)
      </span>
      <input type="text" name="team" value={fields.teamDomain ?? ""} required maxlength={100} />
    </label>
    <label>
      Account ID (optional)
      <input type="text" name="account_id" value={access?.accountId ?? ""} maxlength={32} />
    </label>
    {admin ? (
      <dl class="fields">
        <div>
          <dt>Admin email</dt>
          <dd>
            {fields.adminEmail}
            <input type="hidden" name="admin_email" value={fields.adminEmail} />
          </dd>
        </div>
      </dl>
    ) : (
      <label>
        The admin's email, as Access will assert it
        <input type="email" name="admin_email" value={fields.adminEmail} required maxlength={254} />
      </label>
    )}
    <label>
      Client ID of the admin CLI's service token (optional)
      <input type="text" name="service_token_client_id" value={fields.serviceTokenId} maxlength={100} />
    </label>
    <div class="field">
      <label>
        Cloudflare API token
        <input
          type="password"
          name="api_token"
          autocomplete="off"
          required
          maxlength={200}
          aria-describedby="api-token-hint"
        />
      </label>
      <p class="hint" id="api-token-hint">
        Create a token with these permissions, and a short expiry:
      </p>
      {PERMISSIONS}
    </div>
    <fieldset>
      <legend>Existing objects</legend>
      <label class="check">
        <input type="radio" name="mode" value="reconcile" checked />
        <span>Update the objects Kopje made (normal)</span>
      </label>
      <label class="check">
        <input type="radio" name="mode" value="adopt" />
        <span>Recovery: take over the objects with Kopje's names, whatever they are now</span>
      </label>
    </fieldset>
    <button type="submit" class={primaryClass}>
      {fields.teamDomain === null ? "Create" : "Update"} the Access applications
    </button>
  </form>
);

const AccessSection: FC<{ ctx: StepCtx; result: CheckResult | undefined; primaryClass: string | undefined }> = ({
  ctx,
  result,
  primaryClass,
}) => (
  <li class="stack" id="step-access">
    <h2>Zero Trust and Access</h2>
    <div class="card pad">
      <p>
        Access protects sign-in (<code>/login</code>, <code>/settings</code>, <code>/oauth/authorize</code>) and{" "}
        <code>/admin</code> with two applications. Kopje checks your Zero Trust team, then creates or updates both
        applications and their policies with a short-lived API token. The token is used for this one request only and is
        not kept.
      </p>
      {ctx.fields.teamDomain === null ? (
        <p class="hint">Not configured yet.</p>
      ) : (
        <dl class="fields">
          <div>
            <dt>Team</dt>
            <dd>{ctx.fields.teamDomain}</dd>
          </div>
          {ctx.admin || ctx.access === null ? null : (
            <div>
              <dt>Account</dt>
              <dd>{ctx.access.accountId}</dd>
            </div>
          )}
        </dl>
      )}
      <Result result={result} />
      {ctx.admin || ctx.confirmed ? (
        <AccessForm ctx={ctx} primaryClass={primaryClass} />
      ) : (
        <p class="hint">Confirm the domain first.</p>
      )}
    </div>
  </li>
);

const AdminSection: FC<{
  ready: boolean;
  adminEmail: string;
  result: CheckResult | undefined;
  csrf: string;
  primaryClass: string | undefined;
}> = ({ ready, adminEmail, result, csrf, primaryClass }) => (
  <li class="stack" id="step-admin">
    <h2>The admin</h2>
    <div class="card pad">
      <p>
        The first account, and the only one that may use <code>/admin</code>. Access must admit its email (step 2). This
        fixes the domain and the admin for good.
      </p>
      <Result result={result} />
      {ready ? (
        <form method="post" action="/setup/admin">
          <Csrf token={csrf} />
          <label>
            Username
            <input type="text" name="username" required maxlength={30} pattern="[A-Za-z0-9_]+" />
          </label>
          <label>
            Email
            <input type="email" name="email" value={adminEmail} required maxlength={254} />
          </label>
          <button type="submit" class={primaryClass}>
            Create the admin and finish
          </button>
        </form>
      ) : (
        <p class="hint">Set up the Access applications first.</p>
      )}
    </div>
  </li>
);

const RuntimeCheckSections: FC<{
  csrf: string;
  imagesResult: CheckResult | undefined;
  queueResult: CheckResult;
  cronResult: CheckResult;
  botResult: CheckResult | undefined;
}> = ({ csrf, imagesResult, queueResult, cronResult, botResult }) => (
  <>
    <li class="stack" id="step-images">
      <h2>Images</h2>
      <div class="card pad">
        <p>
          Still image uploads make a preview and a blurhash through the Images binding. This transforms a tiny image
          (one transformation of the monthly allowance; the free plan includes 5,000).
        </p>
        <Result result={imagesResult} />
        <form method="post" action="/setup/check/images">
          <Csrf token={csrf} />
          <button type="submit">Check Images</button>
        </form>
      </div>
    </li>
    <li class="stack" id="step-queue">
      <h2>Queue and cron</h2>
      <div class="card pad">
        <Result result={queueResult} />
        <Result result={cronResult} />
        <form method="post" action="/setup/check/queue">
          <Csrf token={csrf} />
          <button type="submit">Send a probe message</button>
        </form>
        <p class="hint">
          <a href="/setup">Reload</a> after a few seconds to see whether the consumer received it.
        </p>
      </div>
    </li>
    <li class="stack" id="step-bot">
      <h2>Bot Fight Mode</h2>
      <div class="card pad">
        <p>
          Bot Fight Mode challenges requests that look automated. Other servers deliver activities and fetch actors
          without a browser, so it blocks federation: turn it off for this zone (Security, Bots). It cannot be skipped
          for some paths.
        </p>
        <Result result={botResult} />
        <form method="post" action="/setup/check/bot-fight">
          <Csrf token={csrf} />
          <label>
            Cloudflare API token with Zone Read and Bot Management Read (optional)
            <input type="password" name="api_token" autocomplete="off" maxlength={200} />
          </label>
          <button type="submit">Check Bot Fight Mode</button>
        </form>
      </div>
    </li>
  </>
);

function resolveAdminFields(view: SetupView) {
  const config = view.config;
  return {
    domain: config?.domain ?? null,
    teamDomain: config?.teamDomain ?? null,
    adminEmail: config?.adminEmail ?? "",
    serviceTokenId: config?.serviceTokenClientId ?? "",
    adminUsername: config?.adminUsername ?? "",
  };
}

function resolveDraftFields(view: SetupView) {
  const draft = view.draft;
  const access = draft?.access ?? null;
  return {
    domain: draft?.domain ?? null,
    teamDomain: access?.teamDomain ?? null,
    adminEmail: access?.adminEmail ?? "",
    serviceTokenId: access?.serviceTokenClientId ?? "",
    adminUsername: "",
  };
}

function resolveDomainResult(
  explicit: CheckResult | undefined,
  hostProblem: string | null,
  confirmedOrAdmin: boolean,
): CheckResult | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  if (hostProblem !== null) {
    return { status: "fail", text: hostProblem };
  }
  return confirmedOrAdmin ? { status: "pass", text: "" } : undefined;
}

const SetupIntro: FC<{ admin: boolean; adminUsername: string; domain: string | null }> = ({
  admin,
  adminUsername,
  domain,
}) => (
  <div class="intro">
    <h1>{admin ? "Instance status" : "Set up Kopje"}</h1>
    {admin ? (
      <p>
        Signed in as the admin, <strong>{`@${adminUsername}@${domain ?? ""}`}</strong>. The domain and the admin are
        fixed; the checks and the Access applications can be run again.
      </p>
    ) : (
      <p>Go through the steps in order. Each one can be run again.</p>
    )}
    <Checklist />
  </div>
);

const StepsNav: FC<{ steps: readonly { step: SetupStep; title: string; result: CheckResult | undefined }[] }> = ({
  steps,
}) => (
  <nav aria-label="Steps">
    <ol class="toc">
      {steps.map(({ step, title, result }) => (
        <li>
          <a href={`#step-${step}`}>{title}</a>
          <Chip status={result?.status ?? null} />
        </li>
      ))}
    </ol>
  </nav>
);

function buildSetupSteps(
  props: SetupPageProps,
  admin: boolean,
  confirmed: boolean,
): { step: SetupStep; title: string; result: CheckResult | undefined }[] {
  const { results, hostProblem, accessState, images, queue, cron } = props;
  const domainResult = resolveDomainResult(results.domain, hostProblem, admin || confirmed);
  const base: { step: SetupStep; title: string; result: CheckResult | undefined }[] = [
    { step: "domain", title: "Domain", result: domainResult },
    { step: "access", title: "Zero Trust and Access", result: results.access ?? accessState },
    { step: "images", title: "Images", result: results.images ?? images },
    { step: "queue", title: "Queue and cron", result: worst(results.queue ?? queue, cron) },
    { step: "bot", title: "Bot Fight Mode", result: results.bot },
  ];
  return admin ? base : [...base, { step: "admin", title: "The admin", result: results.admin }];
}

export const SetupPage: FC<SetupPageProps> = (props) => {
  const { csrf, host, hostProblem, view, results, queue, cron, images, accessState } = props;
  const admin = props.mode === "admin";
  const fields = admin ? resolveAdminFields(view) : resolveDraftFields(view);
  const confirmed = fields.domain !== null && fields.domain === host;
  const access = view.draft?.access ?? null;
  const steps = buildSetupSteps(props, admin, confirmed);
  const next = steps.find(
    ({ step, result }) => ["domain", "access", "admin"].includes(step) && result?.status !== "pass",
  )?.step;
  const primary = (step: SetupStep) => (step === next ? "primary" : undefined);
  const adminReady = access !== null && confirmed && view.draft?.accessReady === true;
  const ctx: StepCtx = { admin, confirmed, csrf, fields, access };
  return (
    <Layout title={admin ? "Instance status" : "Set up Kopje"} chrome={null}>
      <SetupIntro admin={admin} adminUsername={fields.adminUsername} domain={fields.domain} />
      <StepsNav steps={steps} />
      <ol class="steps sections">
        <DomainSection
          ctx={ctx}
          host={host}
          hostProblem={hostProblem}
          domainResult={results.domain}
          primaryClass={primary("domain")}
        />
        <AccessSection ctx={ctx} result={results.access ?? accessState} primaryClass={primary("access")} />
        <RuntimeCheckSections
          csrf={csrf}
          imagesResult={results.images ?? images}
          queueResult={results.queue ?? queue}
          cronResult={cron}
          botResult={results.bot}
        />
        {admin ? null : (
          <AdminSection
            ready={adminReady}
            adminEmail={fields.adminEmail}
            result={results.admin}
            csrf={csrf}
            primaryClass={primary("admin")}
          />
        )}
      </ol>
      {admin ? null : (
        <form method="post" action="/setup/logout">
          <Csrf token={csrf} />
          <button type="submit">Leave setup</button>
        </form>
      )}
    </Layout>
  );
};

export const ChecklistPage: FC = () => (
  <Layout title="Manual steps" chrome={null}>
    <BackLink href="/setup" label="Back to setup" />
    <h1>Manual steps</h1>
    <Card as="section" class="pad">
      <p>These steps cannot be automated. Do them in the Cloudflare dashboard before or during setup.</p>
      <ol class="list">
        <li>
          <strong>Add the zone.</strong> The instance domain must be on a zone of this Cloudflare account, and the
          Worker must have a custom domain or a route on it. A workers.dev address cannot be used: Access cannot protect
          paths there, and the domain cannot change later.
        </li>
        <li>
          <strong>Create the Zero Trust organization.</strong> Choose a team name and a plan (the Free plan is enough),
          which asks for payment details. Add a login method (one-time PIN works).
        </li>
        <li>
          <strong>Create a short-lived API token</strong> for step 2 with Account, <em>Access: Apps and Policies</em>,
          Edit; Account, <em>Access: Organizations, Identity Providers, and Groups</em>, Read; Account,{" "}
          <em>Access: Service Tokens</em>, Read (with a service token client ID); Account, <em>Account Settings</em>,
          Read (when no account ID is entered); and Zone, <em>Zone</em>, Read plus Zone, <em>Bot Management</em>, Read
          (optional, to check Bot Fight Mode from the wizard). Delete it afterwards.
        </li>
        <li>
          <strong>Optional: a service token for the admin CLI.</strong> Create it under Access, Service credentials, and
          enter its client ID in step 2. Keep the client secret for the CLI.
        </li>
        <li>
          <strong>Optional: Images Paid.</strong> Without it, 5,000 transformations a month are included; each still
          image upload uses two.
        </li>
        <li>
          <strong>Turn off Bot Fight Mode</strong> for the zone.
        </li>
        <li>
          <strong>Set the secrets</strong>: <code>SETUP_TOKEN</code> (at least 32 characters) for this wizard,{" "}
          <code>USER_KEK</code> before the first account is made, <code>VAPID_JWK</code> (optional) for Web Push
          notifications, and remove <code>SETUP_TOKEN</code> once setup is complete.
        </li>
      </ol>
    </Card>
  </Layout>
);

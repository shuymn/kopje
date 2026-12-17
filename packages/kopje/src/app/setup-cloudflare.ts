import { readBoundedBytes, safeFetch } from "../platform/safe-fetch";
import type { AccessDraft } from "../web/types";

// The Cloudflare API calls of /setup, each made with the API token of the one request that carries it; the token is
// never stored or logged, and no message quotes it.

const API = "https://api.cloudflare.com/client/v4";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class SetupProblem extends Error {}

type Envelope<T> = { success?: boolean; result?: T | null; errors?: { message?: string }[] };

async function cloudflare<T>(token: string, path: string, method = "GET", body?: unknown): Promise<T> {
  let envelope: Envelope<T>;
  let status: number;
  try {
    const response = await safeFetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
    status = response.status;
    envelope = JSON.parse(
      new TextDecoder().decode(await readBoundedBytes(response, MAX_RESPONSE_BYTES)),
    ) as Envelope<T>;
  } catch {
    throw new SetupProblem("The Cloudflare API could not be reached or did not answer with JSON.");
  }
  if (envelope.success !== true || envelope.result === null || envelope.result === undefined) {
    const detail = envelope.errors?.[0]?.message ?? `HTTP ${status}`;
    throw new SetupProblem(`The Cloudflare API refused the request (${detail}). Check the token's permissions.`);
  }
  return envelope.result;
}

export type AccessMode = "reconcile" | "adopt";

export type AccessRequest = {
  token: string;
  domain: string;
  team: string;
  accountId: string;
  adminEmail: string;
  serviceTokenClientId: string | null;
  mode: AccessMode;
  known: { signInAud: string; adminAud: string } | null;
  members: string[];
};

type Policy = { name: string; decision: "allow" | "non_identity"; include: Record<string, Record<string, string>>[] };

type AccessApp = { id: string; aud: string; name: string };

type AppSpec = { name: string; paths: string[]; policies: Policy[]; knownAud: string | undefined };

async function soleAccount(token: string): Promise<string> {
  const accounts = await cloudflare<{ id: string }[]>(token, "/accounts");
  if (accounts.length !== 1 || accounts[0] === undefined) {
    throw new SetupProblem(`The token sees ${accounts.length} accounts. Enter the account ID.`);
  }
  return accounts[0].id;
}

async function applyApp(request: AccessRequest, base: string, spec: AppSpec): Promise<AccessApp> {
  const find = async (query: string, matches: (app: AccessApp) => boolean) =>
    (await cloudflare<AccessApp[]>(request.token, `${base}/apps?${query}`)).find(matches);
  const byName = () => find(`name=${encodeURIComponent(spec.name)}&exact=true`, (app) => app.name === spec.name);
  let current: AccessApp | undefined;
  if (request.mode === "adopt") {
    current = await byName();
  } else {
    const aud = spec.knownAud;
    current = aud === undefined ? undefined : await find(`aud=${encodeURIComponent(aud)}`, (app) => app.aud === aud);
    if (current === undefined && (await byName()) !== undefined) {
      throw new SetupProblem(`An Access application named "${spec.name}" exists already. Choose the recovery option.`);
    }
  }
  const body = {
    name: spec.name,
    type: "self_hosted",
    domain: `${request.domain}${spec.paths[0] ?? ""}`,
    destinations: spec.paths.map((path) => ({ type: "public", uri: `${request.domain}${path}` })),
    session_duration: "24h",
    policies: spec.policies.map((policy, index) => ({ ...policy, precedence: index + 1 })),
  };
  return current === undefined
    ? cloudflare<AccessApp>(request.token, `${base}/apps`, "POST", body)
    : cloudflare<AccessApp>(request.token, `${base}/apps/${encodeURIComponent(current.id)}`, "PUT", body);
}

export async function reconcileAccess(request: AccessRequest): Promise<AccessDraft> {
  const { token, domain, adminEmail } = request;
  const accountId = request.accountId === "" ? await soleAccount(token) : request.accountId;
  const base = `/accounts/${accountId}/access`;
  const organization = await cloudflare<{ auth_domain?: string }>(token, `${base}/organizations`);
  if (organization.auth_domain !== `${request.team}.cloudflareaccess.com`) {
    throw new SetupProblem(`This account's Zero Trust team is ${organization.auth_domain ?? "not set up"}.`);
  }
  const adminPolicies: Policy[] = [
    { name: "Kopje admin", decision: "allow", include: [{ email: { email: adminEmail } }] },
  ];
  if (request.serviceTokenClientId !== null) {
    const tokens = await cloudflare<{ id: string; client_id: string }[]>(token, `${base}/service_tokens`);
    const serviceToken = tokens.find((candidate) => candidate.client_id === request.serviceTokenClientId);
    if (serviceToken === undefined) {
      throw new SetupProblem(
        tokens.length === 0
          ? "No service tokens were returned. Check the client ID and grant Access: Service Tokens, Read."
          : "No service token of this account has that client ID.",
      );
    }
    const include = [{ service_token: { token_id: serviceToken.id } }];
    adminPolicies.push({ name: "Kopje admin CLI", decision: "non_identity", include });
  }
  const members = request.members.map((email) => ({ email: { email } }));
  const signIn = await applyApp(request, base, {
    name: `Kopje sign-in (${domain})`,
    paths: ["/login", "/settings", "/oauth/authorize"],
    policies: [{ name: "Kopje members", decision: "allow", include: members }],
    knownAud: request.known?.signInAud,
  });
  const admin = await applyApp(request, base, {
    name: `Kopje admin (${domain})`,
    paths: ["/admin"],
    policies: adminPolicies,
    knownAud: request.known?.adminAud,
  });
  return {
    teamDomain: request.team,
    accountId,
    signInAud: signIn.aud,
    adminAud: admin.aud,
    adminEmail,
    serviceTokenClientId: request.serviceTokenClientId,
  };
}

export async function botFightMode(token: string, domain: string): Promise<boolean> {
  const labels = domain.split(".");
  for (let start = 0; start < labels.length - 1; start++) {
    const name = encodeURIComponent(labels.slice(start).join("."));
    const [zone] = await cloudflare<{ id: string }[]>(token, `/zones?name=${name}`);
    if (zone !== undefined) {
      const bots = await cloudflare<{ fight_mode?: boolean }>(
        token,
        `/zones/${encodeURIComponent(zone.id)}/bot_management`,
      );
      return bots.fight_mode === true;
    }
  }
  throw new SetupProblem("The token sees no zone for this domain.");
}

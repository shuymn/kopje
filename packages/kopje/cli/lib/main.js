import { readFileSync } from "node:fs";

const PACKAGE_JSON = new URL("../../package.json", import.meta.url);

const USAGE = [
  "Usage: kopje-admin <command> [options]",
  "",
  "Commands:",
  "  health                             Check instance Store health (/admin/health)",
  "  invitation list                    List the invitations not yet used",
  "  invitation add <email> <username>  Invite an email; its first sign-in creates the account",
  "  invitation remove <email>          Withdraw an invitation",
  "  version                            Print CLI and instance version",
  "  export                             Export logical NDJSON backup (M4)",
  "  import                             Import logical NDJSON backup (M4)",
  "",
  "Environment:",
  "  KOPJE_ORIGIN             Instance origin (e.g. https://social.example.com)",
  "  CF_ACCESS_CLIENT_ID      Cloudflare Access service token ID",
  "  CF_ACCESS_CLIENT_SECRET  Cloudflare Access service token secret",
  "",
].join("\n");

/**
 * @typedef {{
 *   argv: string[],
 *   env: Record<string, string | undefined>,
 *   stdout: { write: (chunk: string) => unknown },
 *   stderr: { write: (chunk: string) => unknown },
 *   fetchImpl?: typeof fetch
 * }} RunOptions
 */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
function accessHeaders(env) {
  /** @type {Record<string, string>} */
  const headers = { accept: "application/json" };
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers["cf-access-client-id"] = env.CF_ACCESS_CLIENT_ID;
    headers["cf-access-client-secret"] = env.CF_ACCESS_CLIENT_SECRET;
  }
  return headers;
}

/**
 * Calls an /admin endpoint and prints its answer.
 * @param {Required<Pick<RunOptions, "env" | "stdout" | "stderr" | "fetchImpl">>} io
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string>} [body]
 * @returns {Promise<number>}
 */
async function admin({ env, stdout, stderr, fetchImpl }, method, path, body) {
  const origin = env.KOPJE_ORIGIN;
  if (!origin) {
    stderr.write("kopje-admin: KOPJE_ORIGIN is required\n");
    return 1;
  }
  const headers = accessHeaders(env);
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetchImpl(new URL(path, origin), {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    stderr.write(`kopje-admin: ${response.status} ${text}\n`);
    return 1;
  }
  if (text !== "") {
    stdout.write(`${text}\n`);
  }
  return 0;
}

/**
 * @param {Required<Pick<RunOptions, "env" | "stdout" | "stderr" | "fetchImpl">>} io
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function invitation(io, [action, email, username]) {
  if (action === "list" && email === undefined) {
    return admin(io, "GET", "/admin/invitations");
  }
  if (action === "add" && email !== undefined && username !== undefined) {
    return admin(io, "POST", "/admin/invitations", { email, username });
  }
  if (action === "remove" && email !== undefined && username === undefined) {
    return admin(io, "DELETE", `/admin/invitations/${encodeURIComponent(email)}`);
  }
  io.stderr.write(`kopje-admin: invitation takes list, add <email> <username> or remove <email>\n\n${USAGE}`);
  return Promise.resolve(1);
}

/**
 * @param {RunOptions} options
 * @returns {Promise<number>}
 */
export async function run({ argv, env, stdout, stderr, fetchImpl = fetch }) {
  const [command, ...args] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    stdout.write(USAGE);
    return 0;
  }
  const pkg = /** @type {{ version: string }} */ (JSON.parse(readFileSync(PACKAGE_JSON, "utf8")));
  if (command === "version" || command === "--version") {
    stdout.write(`${JSON.stringify({ cli: pkg.version })}\n`);
    return 0;
  }
  const io = { env, stdout, stderr, fetchImpl };
  if (command === "health") {
    return admin(io, "GET", "/admin/health");
  }
  if (command === "invitation") {
    return invitation(io, args);
  }
  stderr.write(`kopje-admin: unknown command "${command}"\n\n${USAGE}`);
  return 1;
}

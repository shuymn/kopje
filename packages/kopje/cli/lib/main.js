import { readFileSync, writeFileSync } from "node:fs";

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
  "  export [--out <path>]              Write the logical NDJSON backup to <path>, or to stdout",
  "  import <path>                      Load a logical NDJSON backup into a freshly set up instance",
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
 * @typedef {Required<Pick<RunOptions, "env" | "stdout" | "stderr" | "fetchImpl">>} Io
 */

/**
 * @param {Io} io
 * @param {string} method
 * @param {string} path
 * @param {{ body?: string, headers?: Record<string, string> }} [request]
 * @returns {Promise<string | null>}
 */
async function request({ env, stderr, fetchImpl }, method, path, { body, headers } = {}) {
  const origin = env.KOPJE_ORIGIN;
  if (!origin) {
    stderr.write("kopje-admin: KOPJE_ORIGIN is required\n");
    return null;
  }
  const response = await fetchImpl(new URL(path, origin), {
    method,
    headers: { ...accessHeaders(env), ...headers },
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  if (!response.ok) {
    stderr.write(`kopje-admin: ${response.status} ${text}\n`);
    return null;
  }
  return text;
}

/**
 * Calls an /admin endpoint and prints its answer.
 * @param {Io} io
 * @param {string} method
 * @param {string} path
 * @param {{ body?: string, headers?: Record<string, string> }} [sent]
 * @returns {Promise<number>}
 */
async function admin(io, method, path, sent) {
  const text = await request(io, method, path, sent);
  if (text === null) {
    return 1;
  }
  if (text !== "") {
    io.stdout.write(`${text}\n`);
  }
  return 0;
}

const JSON_BODY = { "content-type": "application/json" };
const NDJSON = "application/x-ndjson";

/**
 * @param {Io} io
 * @param {string[]} args
 * @returns {Promise<number>}
 */
async function exportBackup(io, [flag, path, ...rest]) {
  if ((flag !== undefined && flag !== "--out") || (flag === "--out" && path === undefined) || rest.length > 0) {
    io.stderr.write(`kopje-admin: export takes --out <path> or nothing\n\n${USAGE}`);
    return 1;
  }
  const dump = await request(io, "GET", "/admin/export", { headers: { accept: NDJSON } });
  if (dump === null) {
    return 1;
  }
  if (path === undefined) {
    io.stdout.write(dump);
  } else {
    writeFileSync(path, dump);
  }
  return 0;
}

/**
 * @param {Io} io
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function importBackup(io, [path, ...rest]) {
  if (path === undefined || rest.length > 0) {
    io.stderr.write(`kopje-admin: import takes the path of a dump\n\n${USAGE}`);
    return Promise.resolve(1);
  }
  const body = readFileSync(path, "utf8");
  return admin(io, "POST", "/admin/import", { body, headers: { "content-type": NDJSON } });
}

/**
 * @param {Io} io
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function invitation(io, [action, email, username]) {
  if (action === "list" && email === undefined) {
    return admin(io, "GET", "/admin/invitations");
  }
  if (action === "add" && email !== undefined && username !== undefined) {
    return admin(io, "POST", "/admin/invitations", { body: JSON.stringify({ email, username }), headers: JSON_BODY });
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
  if (command === "export") {
    return exportBackup(io, args);
  }
  if (command === "import") {
    return importBackup(io, args);
  }
  stderr.write(`kopje-admin: unknown command "${command}"\n\n${USAGE}`);
  return 1;
}

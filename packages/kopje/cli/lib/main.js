import { readFileSync } from "node:fs";

const PACKAGE_JSON = new URL("../../package.json", import.meta.url);

const USAGE = [
  "Usage: kopje-admin <command> [options]",
  "",
  "Commands:",
  "  health   Check instance Store health (/admin/health)",
  "  version  Print CLI and instance version",
  "  export   Export logical NDJSON backup (M4)",
  "  import   Import logical NDJSON backup (M4)",
  "",
  "Environment:",
  "  KOPJE_ADMIN_URL          Instance base URL (e.g. https://social.example.com)",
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
 * @param {RunOptions} options
 * @returns {Promise<number>}
 */
export async function run({ argv, env, stdout, stderr, fetchImpl = fetch }) {
  const [command] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    stdout.write(USAGE);
    return 0;
  }
  const pkg = /** @type {{ version: string }} */ (JSON.parse(readFileSync(PACKAGE_JSON, "utf8")));
  if (command === "version" || command === "--version") {
    stdout.write(`${JSON.stringify({ cli: pkg.version })}\n`);
    return 0;
  }
  if (command === "health") {
    const base = env.KOPJE_ADMIN_URL;
    if (!base) {
      stderr.write("kopje-admin: KOPJE_ADMIN_URL is required\n");
      return 1;
    }
    const url = new URL("/admin/health", base);
    const response = await fetchImpl(url, { headers: accessHeaders(env) });
    const body = await response.text();
    if (!response.ok) {
      stderr.write(`kopje-admin: ${response.status} ${body}\n`);
      return 1;
    }
    stdout.write(`${body}\n`);
    return 0;
  }
  stderr.write(`kopje-admin: unknown command "${command}"\n\n${USAGE}`);
  return 1;
}

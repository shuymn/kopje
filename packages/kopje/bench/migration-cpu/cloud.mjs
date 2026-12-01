// Where the release screen's Workers run (#1761, `run.mjs`): every operation that reaches Cloudflare is a method of a
// cloud object, so that the driver's tests run it against a fake and nothing else in the driver deploys, writes or
// deletes. `wranglerCloud` deploys through wrangler's login (CLOUDFLARE_ACCOUNT_ID picks the account when the login has
// several) and calls the deployed Workers over HTTPS with the bench's token; `localCloud` runs both Workers under one
// `wrangler dev` on the pinned workerd, with FAKE_PITR standing in for point-in-time recovery (the self-check).
//
// The Worker configs are built here from the package's wrangler.jsonc: its compatibility date and flags, its module
// rules, and its `limits.cpu_ms`, the shipped cap every step is measured under and the screen derives from (D3).

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { monotonicNow, noteChild, readJson } from "./state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const packageRoot = resolve(here, "../..");
const require = createRequire(import.meta.url);
const WRANGLER = join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");

// The var each deployed harness carries: the run of `run.mjs` that owns it (a qualification Worker is deleted only
// when it carries its record's id, as bench/held-output does).
const OWNER_VAR = "BENCH_OWNER";

/**
 * What the package's wrangler.jsonc ships: the compatibility date and flags, the module rules, and `limits.cpu_ms`.
 * @param {string} [file]
 * @returns {Promise<{ date: string, flags: string[], rules: unknown[], cpuMs: number }>}
 */
export async function shipped(file = join(packageRoot, "wrangler.jsonc")) {
  const { experimental_readRawConfig: readRawConfig } =
    /** @type {{ experimental_readRawConfig: (args: { config: string }) => { rawConfig: unknown } }} */ (
      /** @type {unknown} */ (await import("wrangler"))
    );
  const raw = /** @type {{ compatibility_date?: string, compatibility_flags?: string[], rules?: unknown[],
    limits?: { cpu_ms?: number } }} */ (readRawConfig({ config: file }).rawConfig);
  const cpuMs = raw.limits?.cpu_ms;
  if (raw.compatibility_date === undefined || typeof cpuMs !== "number") {
    throw new Error(`${file} names no compatibility_date or limits.cpu_ms`);
  }
  return { date: raw.compatibility_date, flags: raw.compatibility_flags ?? [], rules: raw.rules ?? [], cpuMs };
}

/**
 * @typedef {{ harness: string, tail: string }} Names
 * @typedef {{ date: string, flags: string[], rules: unknown[], cpuMs: number, local?: boolean }} Shipped
 * @typedef {{ build: string, owner: string, synthetic?: string | undefined, fault?: string | undefined,
 *   fakePitr?: boolean, tailProxy?: boolean }} Variant
 */

/**
 * The harness Worker's config.
 * @param {Names} names
 * @param {Shipped} ship
 * @param {Variant} variant
 */
export function harnessConfig(names, ship, { build, owner, synthetic, fault, fakePitr, tailProxy }) {
  /** @type {Record<string, string>} */
  const vars = { BENCH_BUILD: build, [OWNER_VAR]: owner };
  if (synthetic !== undefined) {
    vars["SYNTHETIC_SQL"] = synthetic;
  }
  if (fault !== undefined) {
    vars["BENCH_FAULT"] = fault;
  }
  if (fakePitr === true) {
    vars["FAKE_PITR"] = "1";
  }
  return {
    name: names.harness,
    main: join(here, "worker.ts"),
    compatibility_date: ship.date,
    compatibility_flags: ship.flags,
    rules: ship.rules,
    workers_dev: true,
    limits: { cpu_ms: ship.cpuMs },
    vars,
    // The Store object adopts each deploy at once. The default (deferred, up to 300 s) keeps an object that does not
    // hibernate, such as one the driver probes, on its previous code until then (Cloudflare's "Durable Objects code
    // updates"), and a measure arms only on this deploy's version.
    durable_objects: {
      bindings: [{ name: "KEPT", class_name: "KeptStore" }],
      code_update_strategy: { mode: "immediate" },
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["KeptStore"] }],
    tail_consumers: [{ service: names.tail }],
    version_metadata: { binding: "CF_VERSION_METADATA" },
    ...(tailProxy === true ? { services: [{ binding: "TAIL_PROXY", service: names.tail }] } : {}),
  };
}

/**
 * The Tail collector's config.
 * @param {Names} names
 * @param {Shipped} ship
 * @param {string} owner
 */
export function tailConfig(names, ship, owner) {
  return {
    name: names.tail,
    main: join(here, "tail.ts"),
    compatibility_date: ship.date,
    compatibility_flags: ship.flags,
    workers_dev: true,
    limits: { cpu_ms: ship.cpuMs },
    vars: { HARNESS_SCRIPT: names.harness, [OWNER_VAR]: owner },
    durable_objects: { bindings: [{ name: "COLLECTOR", class_name: "Collector" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Collector"] }],
  };
}

/**
 * @typedef {{ timeoutMs?: number }} CallOptions an HTTP call's bound: the time left of the wait that makes it
 * @typedef {{ harness: Record<string, unknown>, tail: Record<string, unknown> }} Configs
 * @typedef {{
 *   deploy(configs: Configs): Promise<{ versionId: string | null }>,
 *   call(store: string, method: string, args: unknown[], options?: CallOptions): Promise<unknown>,
 *   events(since: number, options?: CallOptions): Promise<import("./evaluate.mjs").TraceRow[]>,
 *   probe(id: string, options?: CallOptions): Promise<void>,
 *   stats(since: number, options?: CallOptions): Promise<unknown>,
 *   remove(name: string, owner: string): Promise<boolean>,
 *   close?(): Promise<void>,
 * }} Cloud
 */

/**
 * Runs wrangler and answers its exit code and output. While it runs, its pid is in the lock of `state` (noteChild), so
 * that a later command waits for a deploy that outlived this one.
 * @param {string} state
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ code: number | null, output: string }>}
 */
export function wrangler(state, cwd, args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [WRANGLER, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const pid = child.pid;
    /** @type {Buffer[]} */
    const output = [];
    if (pid !== undefined) {
      try {
        noteChild(state, process.pid, pid, true);
      } catch (error) {
        // Unrecorded, the child could outlive this command unseen by the lock: stop it, and answer only once it is gone,
        // whatever the kill reports (its close comes when it ends).
        child.on("error", () => {});
        // Drained, so that a child the kill did not stop never blocks on a full pipe before it ends.
        child.stdout.resume();
        child.stderr.resume();
        child.on("close", (_code, signal) =>
          done({ code: null, output: `wrangler's pid could not be recorded (${String(error)}); stopped by ${signal}` }),
        );
        try {
          child.kill("SIGKILL");
        } catch {
          // The close still answers.
        }
        return;
      }
      child.on("close", () => {
        try {
          noteChild(state, process.pid, pid, false);
        } catch {
          // The lock keeps the ended pid: a later command sees it exited.
        }
      });
    }
    child.stdout.on("data", (d) => output.push(/** @type {Buffer} */ (d)));
    child.stderr.on("data", (d) => output.push(/** @type {Buffer} */ (d)));
    child.on("error", (error) => done({ code: null, output: String(error) }));
    child.on("close", (code) => done({ code, output: Buffer.concat(output).toString("utf8") }));
  });
}

/** @param {string} dir */
function wranglerEnv(dir) {
  return {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_LOG: "log",
    WRANGLER_LOG_SANITIZE: "true",
    WRANGLER_LOG_PATH: join(dir, "logs"),
  };
}

/**
 * @param {string} url
 * @param {string} token
 * @param {RequestInit} [init]
 * @param {CallOptions} [options] the call, answer included, ends within `timeoutMs` (15 minutes by default)
 */
async function request(url, token, init = {}, { timeoutMs = 15 * 60_000 } = {}) {
  const response = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
  });
  const text = await response.text();
  /** @type {unknown} */
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!response.ok) {
    const error = /** @type {{ error?: unknown } | null} */ (body)?.error;
    throw new Error(`${response.status}: ${typeof error === "string" ? error : text.slice(0, 200)}`);
  }
  return body;
}

/**
 * Calls the harness Worker at `base`: the value of its answer.
 * @param {string} base
 * @param {string} token
 * @param {string} store
 * @param {string} method
 * @param {unknown[]} args
 * @param {CallOptions} [options]
 * @returns {Promise<unknown>}
 */
export async function rpc(base, token, store, method, args, options = {}) {
  const body = await request(
    `${base}/rpc/${method}`,
    token,
    { method: "POST", body: JSON.stringify({ store, args }) },
    options,
  );
  if (typeof body !== "object" || body === null || !("value" in body)) {
    throw new Error("the harness answered no value");
  }
  return body.value;
}

/**
 * The rows the collector at `base` keeps from `since` on.
 * @param {string} base
 * @param {string} token
 * @param {number} since
 * @param {CallOptions} [options]
 * @returns {Promise<import("./evaluate.mjs").TraceRow[]>}
 */
async function eventsSince(base, token, since, options = {}) {
  const body = await request(`${base}/events?since=${since}`, token, {}, options);
  if (!Array.isArray(body)) {
    throw new Error("the collector answered no rows");
  }
  return /** @type {import("./evaluate.mjs").TraceRow[]} */ (body);
}

/**
 * Asks the harness Worker to log the Tail probe `id` (`bench.probe`), which its tail consumer delivers to the collector.
 * @param {string} base
 * @param {string} token
 * @param {string} id
 * @param {CallOptions} [options]
 */
async function probeTail(base, token, id, options = {}) {
  await request(`${base}/probe`, token, { method: "POST", body: JSON.stringify({ id }) }, options);
}

/**
 * The URL wrangler printed for the Worker `name`: `https://<name>.<account subdomain>.workers.dev`, the only one of that
 * name in its output. Any other workers.dev URL there is not the Worker's, and no token is ever sent to it.
 * @param {string} output
 * @param {string} name
 * @returns {{ url: string, subdomain: string }}
 */
function workerUrl(output, name) {
  const found = new Set(
    [...output.matchAll(/https:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev(?![\w.-])/gi)]
      .filter((m) => m[1] === name)
      .map((m) => /** @type {string} */ (m[2])),
  );
  if (found.size !== 1) {
    throw new Error(
      `wrangler deploy of ${name} printed ${found.size === 0 ? "no" : "more than one"} URL of that Worker`,
    );
  }
  const subdomain = /** @type {string} */ ([...found][0]);
  return { url: `https://${name}.${subdomain}.workers.dev`, subdomain };
}

/**
 * The workers.dev subdomain of `url` when it is the Worker `name`'s (`https://<name>.<subdomain>.workers.dev`), else
 * null.
 * @param {unknown} url
 * @param {string} name
 */
function subdomainOf(url, name) {
  if (typeof url !== "string" || !/^[a-z0-9-]+$/i.test(name)) {
    return null;
  }
  return new RegExp(`^https://${name}\\.([a-z0-9-]+)\\.workers\\.dev$`, "i").exec(url)?.[1] ?? null;
}

/**
 * The JSON object in wrangler's output, or null.
 * @param {string} output
 * @returns {unknown}
 */
function jsonIn(output) {
  try {
    return JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}

/**
 * @typedef {(cwd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number | null, output: string }>}
 *   Runner
 */

/**
 * Whose the Worker `name` is: absent, or this state directory's, when every version of its current deployment carries
 * `owner`. Throws when that cannot be read, or when a version does not carry it: nothing is deployed over or deleted.
 * @param {Runner} run
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @param {string} owner
 * @returns {Promise<"absent" | "ours">}
 */
async function ownership(run, dir, env, name, owner) {
  const status = await run(dir, ["deployments", "status", "--name", name, "--json"], env);
  if (status.code !== 0 && status.output.includes("[code: 10007]")) {
    return "absent";
  }
  if (status.code !== 0) {
    throw new Error(`${name}: wrangler deployments status exited with ${String(status.code)}; its owner is unknown`);
  }
  const versions = /** @type {{ versions?: unknown } | null} */ (jsonIn(status.output))?.versions;
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error(`${name}: no version was read from its deployment; its owner is unknown`);
  }
  for (const version of /** @type {{ version_id?: unknown }[]} */ (versions)) {
    const id = version?.version_id;
    if (typeof id !== "string") {
      throw new Error(`${name}: a version without an id; its owner is unknown`);
    }
    const view = await run(dir, ["versions", "view", id, "--name", name, "--json"], env);
    const bindings = /** @type {{ resources?: { bindings?: unknown } } | null} */ (jsonIn(view.output))?.resources
      ?.bindings;
    if (view.code !== 0 || !Array.isArray(bindings)) {
      throw new Error(`${name}: version ${id} could not be read; its owner is unknown`);
    }
    const carried = /** @type {{ name?: unknown, text?: unknown }[]} */ (bindings).some(
      (b) => b?.name === OWNER_VAR && b.text === owner,
    );
    if (!carried) {
      throw new Error(`${name} version ${id} does not carry this state directory's ${OWNER_VAR}: it is left alone`);
    }
  }
  return "ours";
}

/**
 * @typedef {(url: string, token: string, expected: { role: string, deploy: string }, timeoutMs: number) =>
 *   Promise<boolean>} Readiness
 */

/**
 * Whether the Worker at `url` is this deploy's: its token-guarded `GET /ready` answers 200 itself (no redirect
 * followed) with the role and the deploy id it was given, the body read within `timeoutMs`. A workers.dev URL that
 * does not serve yet answers 404, an older version another deploy id, any other responder no such body.
 * @type {Readiness}
 */
export async function ready(url, token, { role, deploy }, timeoutMs) {
  try {
    const response = await fetch(`${url}/ready`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
    });
    if (response.status !== 200) {
      return false;
    }
    const body = /** @type {{ role?: unknown, deploy?: unknown } | null} */ (await response.json());
    return body?.role === role && body.deploy === deploy;
  } catch {
    return false;
  }
}

// How long a fresh deploy's URLs may take to be ready, all tries, answers and waits included; how long one try may
// take; and the pause between tries.
const READY_WAIT_MS = 180_000;
const READY_TRY_MS = 10_000;
const READY_POLL_MS = 3_000;

/**
 * The Workers on Cloudflare.
 * @param {{ state: string, token: string, tmp: string, owner: string, run?: Runner, readiness?: Readiness,
 *   now?: () => number, sleep?: (ms: number) => Promise<unknown>, deployId?: () => string,
 *   names: { harness: string, tail: string } }} options `state` keeps
 *   where the Workers answer; `run` runs wrangler and `readiness` tries a URL (tests pass fakes, and a clock)
 * @returns {Cloud}
 */
export function wranglerCloud({
  state,
  token,
  tmp,
  owner,
  run = (cwd, args, env) => wrangler(state, cwd, args, env),
  readiness = ready,
  now = monotonicNow,
  sleep = delay,
  deployId = () => randomBytes(16).toString("hex"),
  names,
}) {
  const where = join(state, "workers.json");
  /**
   * Where the Workers answer, checked before any token is sent: each the Worker's own URL, both on one workers.dev
   * subdomain.
   * @returns {{ harness: string, tail: string, versionId: string | null }}
   */
  const urls = () => {
    const saved = /** @type {{ harness: string, tail: string, versionId: string | null }} */ (
      JSON.parse(readFileSync(where, "utf8"))
    );
    const harness = subdomainOf(saved.harness, names.harness);
    if (harness === null || harness !== subdomainOf(saved.tail, names.tail)) {
      throw new Error(
        `${where} does not name ${names.harness}'s and ${names.tail}'s URLs on one subdomain: deploy again`,
      );
    }
    return saved;
  };
  return {
    async deploy(configs) {
      if (configs.harness["name"] !== names.harness || configs.tail["name"] !== names.tail) {
        throw new Error(`the configs do not name ${names.harness} and ${names.tail}`);
      }
      mkdirSync(tmp, { recursive: true });
      const dir = mkdtempSync(join(tmp, "bench-cpu-deploy-"));
      try {
        const env = wranglerEnv(dir);
        writeFileSync(join(dir, "secrets.json"), JSON.stringify({ BENCH_TOKEN: token }), { mode: 0o600 });
        // A Worker of the same name that this state directory does not own is never deployed over.
        for (const kind of /** @type {const} */ (["tail", "harness"])) {
          await ownership(run, dir, env, String(configs[kind]["name"]), owner);
        }
        /** @type {Record<string, string>} */
        const found = {};
        /** @type {Set<string>} */
        const subdomains = new Set();
        let versionId = null;
        // Each Worker answers /ready with its role and this deploy's id (BENCH_DEPLOY).
        const deploy = deployId();
        for (const kind of /** @type {const} */ (["tail", "harness"])) {
          const file = join(dir, `${kind}.json`);
          const config = configs[kind];
          const vars = /** @type {Record<string, string>} */ (config["vars"] ?? {});
          writeFileSync(file, JSON.stringify({ ...config, vars: { ...vars, BENCH_DEPLOY: deploy } }, null, 2));
          const result = await run(dir, ["deploy", "--config", file, "--secrets-file", join(dir, "secrets.json")], env);
          if (result.code !== 0) {
            throw new Error(
              `wrangler deploy of ${String(configs[kind]["name"])} exited with ${result.code}:\n` +
                result.output.replaceAll(token, "<token>").slice(-2000),
            );
          }
          const { url, subdomain } = workerUrl(result.output, String(configs[kind]["name"]));
          subdomains.add(subdomain);
          found[kind] = url;
          if (kind === "harness") {
            versionId = /Current Version ID:\s*([0-9a-f-]{36})/.exec(result.output)?.[1] ?? null;
          }
        }
        if (versionId === null) {
          throw new Error(`wrangler deploy of ${names.harness} printed no version id: its traces cannot be told apart`);
        }
        // Both Workers on one account: the same workers.dev subdomain, and the one the last deploy recorded, if any.
        const before = /** @type {{ harness?: string } | null} */ (readJson(where))?.harness;
        if (before !== undefined) {
          subdomains.add(/^https:\/\/[^.]+\.([^.]+)\.workers\.dev$/.exec(before)?.[1] ?? before);
        }
        if (subdomains.size !== 1) {
          throw new Error(`the Workers' URLs name more than one workers.dev subdomain (${[...subdomains].join(", ")})`);
        }
        // A fresh workers.dev URL answers 404 for a while after the deploy: no call is made before both are ready, and
        // where they answer is recorded only then.
        const deadline = now() + READY_WAIT_MS;
        for (const [role, url] of Object.entries(found)) {
          for (;;) {
            const left = deadline - now();
            if (left <= 0) {
              throw new Error(`${url} was not ready within ${READY_WAIT_MS / 1000} s of its deploy`);
            }
            if (await readiness(url, token, { role, deploy }, Math.min(READY_TRY_MS, left))) {
              if (now() >= deadline) {
                throw new Error(`${url} answered ready only after ${READY_WAIT_MS / 1000} s`);
              }
              break;
            }
            await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - now())));
          }
        }
        mkdirSync(state, { recursive: true, mode: 0o700 });
        writeFileSync(where, JSON.stringify({ ...found, versionId }), { mode: 0o600 });
        return { versionId };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    // async, so a missing workers.json rejects the returned promise rather than throwing synchronously
    call: async (store, method, args, options) => rpc(urls().harness, token, store, method, args, options),
    events: async (since, options) => eventsSince(urls().tail, token, since, options),
    probe: async (id, options) => probeTail(urls().harness, token, id, options),
    stats: async (since, options) => request(`${urls().tail}/stats?since=${since}`, token, {}, options),
    async remove(name, owner) {
      mkdirSync(tmp, { recursive: true });
      const dir = mkdtempSync(join(tmp, "bench-cpu-remove-"));
      try {
        const env = wranglerEnv(dir);
        if ((await ownership(run, dir, env, name, owner)) === "absent") {
          return true;
        }
        const deleted = await run(dir, ["delete", name, "--force"], env);
        if (deleted.code !== 0) {
          return false;
        }
        const after = await run(dir, ["deployments", "status", "--name", name, "--json"], env);
        return after.code !== 0 && after.output.includes("[code: 10007]");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** @returns {Promise<number>} */
function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

/**
 * Both Workers under one `wrangler dev`, restarted on each deploy over the same persisted state. The collector is read
 * through the harness's TAIL_PROXY binding, which only this config carries.
 * @param {{ dir: string, token: string, log: (line: string) => void }} options
 * @returns {Cloud}
 */
export function localCloud({ dir, token, log }) {
  /** @type {import("node:child_process").ChildProcess | null} */
  let child = null;
  let base = "";
  let deploys = 0;
  const stop = async () => {
    if (child === null) {
      return;
    }
    const running = child;
    child = null;
    const exited = new Promise((done) => running.once("exit", done));
    running.kill("SIGINT");
    const stopped = await Promise.race([exited.then(() => true), delay(15_000).then(() => false)]);
    if (!stopped) {
      running.kill("SIGKILL");
    }
  };
  return {
    async deploy(configs) {
      await stop();
      deploys += 1;
      mkdirSync(dir, { recursive: true });
      const harness = {
        ...configs.harness,
        vars: { .../** @type {object} */ (configs.harness["vars"]), BENCH_TOKEN: token },
      };
      const tail = {
        ...configs.tail,
        vars: { .../** @type {object} */ (configs.tail["vars"]), BENCH_TOKEN: token, LOCAL_TRACES: "1" },
      };
      writeFileSync(join(dir, "harness.json"), JSON.stringify(harness, null, 2));
      writeFileSync(join(dir, "tail.json"), JSON.stringify(tail, null, 2));
      const port = await freePort();
      const inspector = await freePort();
      const out = join(dir, `dev-${deploys}.log`);
      writeFileSync(out, "");
      child = spawn(
        process.execPath,
        [
          WRANGLER,
          "dev",
          "-c",
          join(dir, "harness.json"),
          "-c",
          join(dir, "tail.json"),
          "--ip",
          "127.0.0.1",
          "--port",
          String(port),
          "--inspector-port",
          String(inspector),
          "--persist-to",
          join(dir, "persist"),
          "--log-level",
          "info",
        ],
        { cwd: dir, env: { ...wranglerEnv(dir), TMPDIR: dir }, stdio: ["ignore", "pipe", "pipe"] },
      );
      const sink = (/** @type {Buffer} */ d) => writeFileSync(out, d, { flag: "a" });
      child.stdout?.on("data", sink);
      child.stderr?.on("data", sink);
      base = `http://127.0.0.1:${port}`;
      const until = Date.now() + 120_000;
      for (;;) {
        try {
          await request(`${base}/events?since=0`, token);
          break;
        } catch (error) {
          if (Date.now() > until || child === null || child.exitCode !== null) {
            throw new Error(`wrangler dev did not answer (${out})`, { cause: error });
          }
          await delay(500);
        }
      }
      log(`local: wrangler dev on ${base} (${out})`);
      return { versionId: null };
    },
    call: (store, method, args, options) => rpc(base, token, store, method, args, options),
    events: (since, options) => eventsSince(base, token, since, options),
    probe: (id, options) => probeTail(base, token, id, options),
    stats: (since, options) => request(`${base}/stats?since=${since}`, token, {}, options),
    async remove() {
      await stop();
      return true;
    },
    close: stop,
  };
}

/**
 * The pid of a process known to have exited: the journal and lock of a simulated crash name it.
 * @returns {number}
 */
export function exitedPid() {
  const out = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(out);
}

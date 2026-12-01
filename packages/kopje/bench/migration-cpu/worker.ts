// The harness Worker of the release screen (#1761, `run.mjs` deploys and drives it): the KeptStore object
// (`harness.ts`) at `idFromName(<store name>)`, reached through one route that requires the bench's token.
//
//   POST /rpc/<method>   {store, args}   calls KeptStore.<method>(...args); answers {value} or {error} (status 500)
//
// The token is the secret BENCH_TOKEN, compared in constant time; BENCH_BUILD names the build (`kopje-bench-cpu@<input
// digest>`). SYNTHETIC_SQL (a qualification or `--synthetic` measure only) appends one migration; BENCH_FAULT
// (qualification only) is Q3b's fault; FAKE_PITR and TAIL_PROXY (the local self-check only) stand in for point-in-time
// recovery and for the collector's own URL.
import { DurableObject } from "cloudflare:workers";

import { Harness } from "./harness";

interface Env {
  KEPT: DurableObjectNamespace<KeptStore>;
  BENCH_TOKEN: string;
  BENCH_BUILD: string;
  SYNTHETIC_SQL?: string;
  BENCH_FAULT?: string;
  FAKE_PITR?: string;
  // The local self-check only: the collector, read through this Worker (`wrangler dev` serves only the first config).
  TAIL_PROXY?: Fetcher;
}

const METHODS = new Set([
  "catalog",
  "prepare",
  "seedPlan",
  "seed",
  "seedFinish",
  "permit",
  "revoke",
  "start",
  "disarm",
  "state",
  "probe",
  "bookmark",
  "bookmarkAt",
  "restore",
]);

export class KeptStore extends DurableObject<Env> {
  readonly #harness: Harness;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#harness = new Harness(ctx, {
      build: env.BENCH_BUILD,
      syntheticSql: env.SYNTHETIC_SQL === undefined || env.SYNTHETIC_SQL === "" ? undefined : env.SYNTHETIC_SQL,
      fault: env.BENCH_FAULT === "prefault" ? "prefault" : undefined,
      fakePitr: env.FAKE_PITR === "1",
      localTrace:
        env.TAIL_PROXY === undefined
          ? undefined
          : async (row) => {
              await env.TAIL_PROXY?.fetch("http://collector/local", {
                method: "POST",
                headers: { authorization: `Bearer ${env.BENCH_TOKEN}` },
                body: JSON.stringify([row]),
              });
            },
    });
    void ctx.blockConcurrencyWhile(() => this.#harness.startup());
  }

  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    await this.#harness.alarm(info);
  }

  // The method's answer as JSON text (null for none).
  async call(method: string, args: unknown[]): Promise<string> {
    const fn = METHODS.has(method)
      ? (this.#harness as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method]
      : undefined;
    if (fn === undefined) {
      throw new Error(`no method ${method}`);
    }
    const value: unknown = await fn.apply(this.#harness, args);
    return JSON.stringify(value ?? null);
  }
}

// Whether the request carries the token: a constant-time comparison of the SHA-256 digests.
async function authorized(request: Request, token: string): Promise<boolean> {
  const given = request.headers.get("authorization") ?? "";
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return token.length >= 32 && crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await authorized(request, env.BENCH_TOKEN ?? ""))) {
      return new Response("forbidden", { status: 403 });
    }
    const pathname = new URL(request.url).pathname;
    if (env.TAIL_PROXY !== undefined && pathname === "/events") {
      return env.TAIL_PROXY.fetch(request);
    }
    const method = /^\/rpc\/(\w+)$/.exec(pathname)?.[1];
    if (request.method !== "POST" || method === undefined) {
      return new Response("not found", { status: 404 });
    }
    const body = await request.json<{ store?: unknown; args?: unknown }>();
    if (typeof body.store !== "string" || !/^[\w-]{1,64}$/.test(body.store) || !Array.isArray(body.args)) {
      return Response.json({ error: "a store name and args are required" }, { status: 400 });
    }
    try {
      const value = await env.KEPT.get(env.KEPT.idFromName(body.store)).call(method, body.args);
      return new Response(`{"value":${value}}`, { headers: { "content-type": "application/json" } });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

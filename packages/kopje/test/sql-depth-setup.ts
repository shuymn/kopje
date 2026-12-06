import { env } from "cloudflare:workers";
import { afterAll, expect, inject } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { Db } from "../src/db/sql";
import { BACKUP_HOLD_SQL } from "../src/domain/media-gc";
import { gcAtViolations } from "./gc-at-audit";
import {
  type AuditedStatement,
  auditDecision,
  bindsPattern,
  callerFrames,
  fragmentCount,
  type PlannedSample,
  type PlanRow,
  type PlanSchema,
  planSignatures,
  sampleKey,
  statementId,
  withoutFragment,
} from "./plan-audit";
import { PLAN_AUDIT_ALLOWANCES } from "./plan-audit-allowances";
import { PLAN_AUDIT_ENTRIES } from "./plan-audit-entries";
import { auditStore, type PlannedOrRefused } from "./plan-audit-store";

// Setup of every Workers suite: records each statement run through Db, then prepares each on Node at the guard's limit
// (test-node/sql-depth.ts) and audits its plan (test/plan-audit.ts) and its gc_at writes (test/gc-at-audit.ts).

declare module "vitest" {
  interface ProvidedContext {
    planAuditRun: string;
  }
}

export type Recorded = { samples: SqlStorageValue[][]; production: boolean; measured: boolean; sites: string[] };

export const statements = new Map<string, Recorded>();

export type DeepStatement = { limit: number | null; sql: string };

const MAX_SITES = 3;
const MAX_SAMPLES = 3;
const SITE_FRAMES = 5;
const STACK_FRAMES = SITE_FRAMES + 8;

function capture(): Error {
  const V8 = Error as ErrorConstructor & { stackTraceLimit: number };
  const limit = V8.stackTraceLimit;
  V8.stackTraceLimit = STACK_FRAMES;
  const error = new Error();
  V8.stackTraceLimit = limit;
  return error;
}

const LOOKS = 20;
const looks = new Map<string, number>();
const EVERY_SITE = new Set([BACKUP_HOLD_SQL]);

function record(query: string, params: SqlStorageValue[], call?: Error): void {
  const seen = statements.get(query);
  const key = seen === undefined || seen.samples.length >= MAX_SAMPLES ? undefined : sampleKey(params);
  const newSample = seen === undefined || (key !== undefined && !seen.samples.some((s) => sampleKey(s) === key));
  const everySite = EVERY_SITE.has(query);
  const newSite =
    everySite || !(seen?.production === true && (seen.sites.length >= MAX_SITES || (looks.get(query) ?? 0) >= LOOKS));
  if (!newSample && !newSite) {
    return;
  }
  const { frames, production } = callerFrames((call ?? capture()).stack ?? "");
  const measured = production || call === undefined;
  const site = frames.slice(0, SITE_FRAMES).join(" < ");
  if (seen === undefined) {
    statements.set(query, { samples: production ? [params] : [], production, measured, sites: [site] });
    return;
  }
  if (production && newSample) {
    seen.samples.push(params);
  }
  if (!newSite) {
    return;
  }
  seen.measured ||= measured;
  if (production && !seen.production) {
    seen.production = true;
    seen.sites = [site, ...seen.sites.filter((s) => s !== site)].slice(0, everySite ? undefined : MAX_SITES);
  } else if ((everySite || seen.sites.length < MAX_SITES) && !seen.sites.includes(site)) {
    seen.sites.push(site);
  } else if (seen.production) {
    looks.set(query, (looks.get(query) ?? 0) + 1);
  }
}

const recorder = Symbol.for("kopje.sql-depth.statements");
const prototype = Db.prototype as Db & { [recorder]?: typeof record };
if (prototype[recorder] === undefined) {
  // oxlint-disable-next-line typescript/unbound-method -- each is called back on the Db it was called on
  const { all, run, iterate } = prototype;
  prototype.all = function (this: Db, query: string, ...params: SqlStorageValue[]) {
    prototype[recorder]!(query, params);
    return all.call(this, query, ...params);
  } as typeof all;
  prototype.run = function (this: Db, query: string, ...params: SqlStorageValue[]) {
    prototype[recorder]!(query, params);
    return run.call(this, query, ...params);
  };
  prototype.iterate = function (this: Db, query: string, ...params: SqlStorageValue[]) {
    const rows = iterate.call(this, query, ...params);
    const call = capture();
    return (function* () {
      prototype[recorder]!(query, params, call);
      return yield* rows;
    })();
  } as typeof iterate;
}
prototype[recorder] = record;

// workerd's error when the connection to a Node service (Miniflare's loopback server) drops, thrown by the fetch or by
// reading the body. Seen on a loaded host.
const DROPPED = "Network connection lost.";

export async function measureWith(service: Pick<Fetcher, "fetch">, sql: string[]): Promise<DeepStatement[]> {
  const body = JSON.stringify(sql);
  const answer = async (): Promise<DeepStatement[]> => {
    const response = await service.fetch("http://sql-depth/", { method: "POST", body });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`the SQL depth service answered ${response.status}: ${text}`);
    }
    return JSON.parse(text) as DeepStatement[];
  };
  try {
    return await answer();
  } catch (error) {
    if (!(error instanceof Error && error.message === DROPPED)) {
      throw error;
    }
    return answer();
  }
}

export function measure(sql: string[]): Promise<DeepStatement[]> {
  return measureWith((env as unknown as { SQL_DEPTH: Fetcher }).SQL_DEPTH, sql);
}

type PlanCache = {
  scope: string;
  store: ReturnType<typeof auditStore> | undefined;
  ids: Map<string, string>;
  plans: Map<string, PlannedSample>;
};
const PLAN_CACHE = Symbol.for("kopje.plan-audit.cache");

async function planCache(): Promise<PlanCache> {
  const scope = `${inject("planAuditRun")} ${await statementId(MIGRATIONS.map((m) => `${m.name}\n${m.sql}`).join("\n"))}`;
  const holder = globalThis as { [PLAN_CACHE]?: PlanCache };
  if (holder[PLAN_CACHE]?.scope !== scope) {
    holder[PLAN_CACHE] = { scope, store: undefined, ids: new Map(), plans: new Map() };
  }
  return holder[PLAN_CACHE];
}

async function planOnAuditStore(
  cache: PlanCache,
  queries: { sql: string; params: SqlStorageValue[] }[],
): Promise<{ schema: PlanSchema; planned: PlannedOrRefused[] }> {
  for (let attempt = 0; ; attempt++) {
    const pending = (cache.store ??= auditStore());
    try {
      const store = await pending;
      return { schema: store.schema, planned: await store.plan(queries) };
    } catch (error) {
      if (cache.store === pending) {
        cache.store = undefined;
      }
      if (attempt > 0) {
        throw error;
      }
    }
  }
}

export async function auditPlans(
  recorded: ReadonlyMap<string, Recorded>,
): Promise<{ failures: string[]; unseen: string[] }> {
  const cache = await planCache();
  const failures: string[] = [];
  const production = [...recorded].filter(([, seen]) => seen.production);
  for (const [sql, seen] of production) {
    if (!cache.ids.has(sql)) {
      cache.ids.set(sql, await statementId(sql));
    }
    if (bindsPattern(sql)) {
      failures.push(`plan audit: a LIKE or GLOB pattern takes a parameter (${seen.sites[0]})\n  sql: ${sql}`);
    }
  }
  const keyOf = (sql: string, params: readonly unknown[]) => `${cache.ids.get(sql)!} ${sampleKey(params)}`;
  const unplanned = new Map<string, { sql: string; params: SqlStorageValue[] }>();
  for (const [sql, seen] of production) {
    for (const params of seen.samples) {
      const key = keyOf(sql, params);
      if (!cache.plans.has(key)) {
        unplanned.set(key, { sql, params });
      }
    }
  }
  if (unplanned.size > 0) {
    const queries = [...unplanned.values()].flatMap(({ sql, params }) => [
      { sql, params },
      ...PLAN_AUDIT_ALLOWANCES.filter(({ fragment }) => fragmentCount(sql, fragment) > 0).map(({ fragment }) => ({
        sql: withoutFragment(sql, fragment),
        params,
      })),
    ]);
    const { schema, planned } = await planOnAuditStore(cache, queries);
    let n = 0;
    for (const [key, { sql, params }] of unplanned) {
      const { plan, error } = planned[n++]!;
      const without: Record<string, PlanRow[] | null> = {};
      for (const { fragment } of PLAN_AUDIT_ALLOWANCES.filter((a) => fragmentCount(sql, a.fragment) > 0)) {
        const stripped = planned[n++]!;
        without[fragment] = stripped.error === undefined ? stripped.plan : null;
      }
      const violations = error === undefined ? planSignatures(sql, plan, schema) : [];
      cache.plans.set(key, { params, plan, violations, without, ...(error === undefined ? {} : { error }) });
    }
  }
  const audited: AuditedStatement[] = production.map(([sql, seen]) => ({
    id: cache.ids.get(sql)!,
    sql,
    sites: seen.sites,
    samples: seen.samples.map((params) => cache.plans.get(keyOf(sql, params))!),
  }));
  const decision = auditDecision(audited, PLAN_AUDIT_ENTRIES, PLAN_AUDIT_ALLOWANCES);
  return { failures: [...failures, ...decision.failures], unseen: decision.unseen };
}

const AUDIT_TIMEOUT_MS = 120_000;

afterAll(async () => {
  expect(await measure([...statements].filter(([, seen]) => seen.measured).map(([sql]) => sql))).toEqual([]);
  const { failures: planFailures, unseen } = await auditPlans(statements);
  if (unseen.length > 0) {
    console.log(unseen.join("\n"));
  }
  const failures = [
    ...planFailures,
    ...gcAtViolations(
      [...statements].filter(([, seen]) => seen.production).map(([sql, seen]) => ({ sql, sites: seen.sites })),
    ),
  ];
  if (failures.length > 0) {
    throw new Error(failures.join("\n\n"));
  }
}, AUDIT_TIMEOUT_MS);

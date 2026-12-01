// The release screen's Tail collector (#1761): the harness Worker names it as its tail consumer, and it keeps the
// harness's alarm traces (`trace.ts`) in a collector object, read back by `run.mjs` with the bench's token.
//
//   POST /local               (LOCAL_TRACES only) the harness's own rows, in the local self-check
//   GET /events?since=<ms>   the kept rows with eventTimestamp at or after `since` (or no timestamp), oldest first
//   GET /ready                {role: "tail", deploy: BENCH_DEPLOY}: the deploy's readiness
//   GET /stats?since=<ms>    the deliveries the collector received from `since` on: each batch's time, its events, the
//                             rows kept of them, and its events by script and version (a measure's diagnostic)
//
// Rows older than RETENTION_MS are pruned on read.
import { DurableObject } from "cloudflare:workers";

import { authorized } from "./auth";
import { keptTrace, type TraceRow } from "./trace";

interface Env {
  COLLECTOR: DurableObjectNamespace<Collector>;
  BENCH_TOKEN: string;
  HARNESS_SCRIPT: string;
  BENCH_DEPLOY?: string;
  LOCAL_TRACES?: string;
}

const RETENTION_MS = 30 * 24 * 3_600_000;

// One Tail delivery, as the collector notes it: its events, the rows kept of them, and its events counted by
// "<script> <version> <event type>".
export type Batch = { events: number; kept: number; by: Record<string, number> };

export function batchOf(events: TraceItem[], kept: number): Batch {
  const by: Record<string, number> = {};
  for (const item of events) {
    const event = item.event;
    const type =
      event === null
        ? "none"
        : "request" in event
          ? "fetch"
          : "rpcMethod" in event
            ? "jsrpc"
            : "scheduledTime" in event && !("cron" in event)
              ? "alarm"
              : "other";
    const key = `${item.scriptName ?? "?"} ${item.scriptVersion?.id ?? "?"} ${type}`;
    by[key] = (by[key] ?? 0) + 1;
  }
  return { events: events.length, kept, by };
}

export class Collector extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS traces (id INTEGER PRIMARY KEY, received INTEGER NOT NULL, at INTEGER, row TEXT NOT NULL)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY, received INTEGER NOT NULL, batch TEXT NOT NULL)",
    );
  }

  // Notes one delivery of the Tail, whether or not any of its events was kept.
  note(batch: Batch): void {
    this.ctx.storage.sql.exec("INSERT INTO batches (received, batch) VALUES (?, ?)", Date.now(), JSON.stringify(batch));
  }

  // The deliveries received from `since` on, as a JSON array.
  stats(since: number): string {
    this.ctx.storage.sql.exec("DELETE FROM batches WHERE received < ?", Date.now() - RETENTION_MS);
    const batches = this.ctx.storage.sql
      .exec<{ received: number; batch: string }>(
        "SELECT received, batch FROM batches WHERE received >= ? ORDER BY id",
        since,
      )
      .toArray()
      .map((r) => `{"received":${r.received},"batch":${r.batch}}`);
    return `[${batches.join(",")}]`;
  }

  // Keeps the rows, and answers how many.
  add(rows: TraceRow[]): number {
    const received = Date.now();
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        "INSERT INTO traces (received, at, row) VALUES (?, ?, ?)",
        received,
        row.eventTimestamp,
        JSON.stringify(row),
      );
    }
    return rows.length;
  }

  // The kept rows as a JSON array.
  list(since: number): string {
    this.ctx.storage.sql.exec("DELETE FROM traces WHERE received < ?", Date.now() - RETENTION_MS);
    const rows = this.ctx.storage.sql
      .exec<{ row: string }>("SELECT row FROM traces WHERE at IS NULL OR at >= ? ORDER BY id", since)
      .toArray()
      .map((r) => r.row);
    return `[${rows.join(",")}]`;
  }
}

export default {
  async tail(events: TraceItem[], env: Env): Promise<void> {
    const rows = events.map((item) => keptTrace(item, env.HARNESS_SCRIPT)).filter((row) => row !== null);
    const collector = env.COLLECTOR.getByName("traces");
    await collector.note(batchOf(events, rows.length));
    if (rows.length > 0) {
      await collector.add(rows);
    }
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await authorized(request, env.BENCH_TOKEN ?? ""))) {
      return new Response("forbidden", { status: 403 });
    }
    const url = new URL(request.url);
    if (env.LOCAL_TRACES === "1" && request.method === "POST" && url.pathname === "/local") {
      // The local self-check only: the harness's own traces, as `wrangler dev` delivers no Tail events.
      const rows = await request.json<TraceRow[]>();
      return Response.json(await env.COLLECTOR.getByName("traces").add(rows));
    }
    if (request.method === "GET" && url.pathname === "/ready") {
      return Response.json({ role: "tail", deploy: env.BENCH_DEPLOY ?? null });
    }
    if (request.method !== "GET" || (url.pathname !== "/events" && url.pathname !== "/stats")) {
      return new Response("not found", { status: 404 });
    }
    const since = Number(url.searchParams.get("since") ?? "0");
    const collector = env.COLLECTOR.getByName("traces");
    const from = Number.isFinite(since) ? since : 0;
    const body = url.pathname === "/stats" ? await collector.stats(from) : await collector.list(from);
    return new Response(body, { headers: { "content-type": "application/json" } });
  },
} satisfies ExportedHandler<Env>;

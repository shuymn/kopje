// The release screen's Tail collector (#1761): the harness Worker names it as its tail consumer, and it keeps the
// harness's alarm traces (`trace.ts`) in a collector object, read back by `run.mjs` with the bench's token.
//
//   POST /local               (LOCAL_TRACES only) the harness's own rows, in the local self-check
//   GET /events?since=<ms>   the kept rows with eventTimestamp at or after `since` (or no timestamp), oldest first
//
// Rows older than RETENTION_MS are pruned on read.
import { DurableObject } from "cloudflare:workers";

import { keptTrace, type TraceRow } from "./trace";

interface Env {
  COLLECTOR: DurableObjectNamespace<Collector>;
  BENCH_TOKEN: string;
  HARNESS_SCRIPT: string;
  LOCAL_TRACES?: string;
}

const RETENTION_MS = 30 * 24 * 3_600_000;

export class Collector extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS traces (id INTEGER PRIMARY KEY, received INTEGER NOT NULL, at INTEGER, row TEXT NOT NULL)",
    );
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

async function authorized(request: Request, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(request.headers.get("authorization") ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${token}`)),
  ]);
  return token.length >= 32 && crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async tail(events: TraceItem[], env: Env): Promise<void> {
    const rows = events.map((item) => keptTrace(item, env.HARNESS_SCRIPT)).filter((row) => row !== null);
    if (rows.length > 0) {
      await env.COLLECTOR.getByName("traces").add(rows);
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
    if (request.method !== "GET" || url.pathname !== "/events") {
      return new Response("not found", { status: 404 });
    }
    const since = Number(url.searchParams.get("since") ?? "0");
    const rows = await env.COLLECTOR.getByName("traces").list(Number.isFinite(since) ? since : 0);
    return new Response(rows, { headers: { "content-type": "application/json" } });
  },
} satisfies ExportedHandler<Env>;

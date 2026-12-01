import { describe, expect, it } from "vitest";

import tail from "../bench/migration-cpu/tail";
import { keptTrace, type TraceRow } from "../bench/migration-cpu/trace";

// The Tail collector keeps the harness's alarm invocations (bench/migration-cpu/trace.ts, C14): an alarm event carries a
// scheduled time and no cron. A fetch or JS RPC of the harness is kept as another event's trace only when it carries a
// bench or upgrade entry; a Cron, a Tail event and another script's are dropped, and of the logs only the harness's
// and the kernel's upgrade entries are kept.

const HARNESS = "kopje-bench-cpu";

function item(event: TraceItem["event"], over: Partial<TraceItem> = {}): TraceItem {
  return {
    event,
    eventTimestamp: 1_000,
    logs: [
      { timestamp: 1, level: "log", message: [{ event: "bench.alarm", run: "r", n: 1 }] },
      { timestamp: 2, level: "log", message: [JSON.stringify({ event: "kopje.store.upgrade.step", step: "0001_a" })] },
      { timestamp: 3, level: "log", message: [{ event: "kopje.request", path: "/" }] },
      { timestamp: 4, level: "log", message: ["plain text"] },
    ],
    exceptions: [],
    diagnosticsChannelEvents: [],
    scriptName: HARNESS,
    scriptVersion: { id: "v1" },
    durableObjectId: "do1",
    outcome: "ok",
    executionModel: "durableObject",
    truncated: false,
    cpuTime: 42,
    wallTime: 50,
    ...over,
  };
}

describe("the collector's filter", () => {
  it("keeps a harness alarm event with its fields and the bench and upgrade entries", () => {
    expect(keptTrace(item({ scheduledTime: new Date(900) }), HARNESS)).toEqual({
      eventTimestamp: 1_000,
      scheduledTime: 900,
      cpuTime: 42,
      wallTime: 50,
      outcome: "ok",
      truncated: false,
      scriptVersionId: "v1",
      durableObjectId: "do1",
      logs: [
        { event: "bench.alarm", run: "r", n: 1 },
        { event: "kopje.store.upgrade.step", step: "0001_a" },
      ],
    });
  });

  it("keeps an alarm event without the optional fields as null", () => {
    const { scriptVersion: _v, durableObjectId: _d, ...bare } = item({ scheduledTime: new Date(900) });
    expect(keptTrace(bare as TraceItem, HARNESS)).toMatchObject({ scriptVersionId: null, durableObjectId: null });
  });

  it("keeps a fetch or JS RPC of the harness carrying a kept entry as another event's trace", () => {
    const fetch = { request: { method: "POST", url: "https://x/rpc/state", headers: {}, cf: {} } };
    for (const event of [fetch, { rpcMethod: "call" }]) {
      expect(keptTrace(item(event), HARNESS)).toEqual({
        eventTimestamp: 1_000,
        scheduledTime: null,
        cpuTime: 42,
        wallTime: 50,
        outcome: "ok",
        truncated: false,
        scriptVersionId: "v1",
        durableObjectId: "do1",
        logs: [
          { event: "bench.alarm", run: "r", n: 1 },
          { event: "kopje.store.upgrade.step", step: "0001_a" },
        ],
        kind: "other",
      });
    }
  });

  it("drops a Cron, a Tail event, a fetch or JS RPC with no kept entry, and another script's alarm", () => {
    const fetch = { request: { method: "POST", url: "https://x/rpc/state", headers: {}, cf: {} } };
    const plain = { logs: [{ timestamp: 1, level: "log", message: [{ event: "kopje.request" }] }] };
    const dropped = [
      item({ scheduledTime: 900, cron: "* * * * *" }),
      item(fetch, plain),
      item({ rpcMethod: "call" }, plain),
      item({ rpcMethod: "call" }, { scriptName: "den" }),
      item({ consumedEvents: [{ scriptName: HARNESS }] }),
      item(null),
      item({ scheduledTime: new Date(900) }, { scriptName: "kopje-bench-cpu-tail" }),
      item({ scheduledTime: new Date(900) }, { scriptName: "den" }),
    ];
    expect(dropped.map((i) => keptTrace(i, HARNESS))).toEqual(dropped.map(() => null));
  });
});

describe("the collector's local route", () => {
  const TOKEN = "t".repeat(32);
  const ROW: TraceRow = {
    eventTimestamp: 1_000,
    scheduledTime: 900,
    cpuTime: null,
    wallTime: null,
    outcome: "ok",
    truncated: false,
    scriptVersionId: null,
    durableObjectId: null,
    logs: [{ event: "bench.alarm", run: "r", n: 1 }],
  };

  async function post(local: boolean) {
    const added: TraceRow[][] = [];
    const env = {
      BENCH_TOKEN: TOKEN,
      HARNESS_SCRIPT: HARNESS,
      ...(local ? { LOCAL_TRACES: "1" } : {}),
      COLLECTOR: {
        getByName: () => ({
          add: (rows: TraceRow[]) => {
            added.push(rows);
            return rows.length;
          },
        }),
      },
    } as unknown as Parameters<typeof tail.fetch>[1];
    const request = new Request("http://collector/local", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify([ROW]),
    });
    const response = await tail.fetch(request, env);
    return { status: response.status, added };
  }

  it("keeps the harness's own rows only where the local self-check turned it on", async () => {
    expect(await post(true)).toEqual({ status: 200, added: [[ROW]] });
    expect(await post(false)).toEqual({ status: 404, added: [] });
  });
});

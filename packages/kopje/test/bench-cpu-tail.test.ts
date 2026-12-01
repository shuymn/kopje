import { describe, expect, it } from "vitest";

import { keptTrace } from "../bench/migration-cpu/trace";

// The Tail collector keeps only the harness's alarm invocations (bench/migration-cpu/trace.ts, C14): an alarm event
// carries a scheduled time and no cron, so a fetch, a JS RPC, a Cron, a Tail event and another script's are dropped,
// and of the logs only the harness's and the kernel's upgrade entries are kept.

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

  it("drops a Cron, a fetch, a JS RPC and a Tail event of the harness, and another script's alarm", () => {
    const fetch = { request: { method: "POST", url: "https://x/rpc/state", headers: {}, cf: {} } };
    const dropped = [
      item({ scheduledTime: 900, cron: "* * * * *" }),
      item(fetch),
      item({ rpcMethod: "call" }),
      item({ consumedEvents: [{ scriptName: HARNESS }] }),
      item(null),
      item({ scheduledTime: new Date(900) }, { scriptName: "kopje-bench-cpu-tail" }),
      item({ scheduledTime: new Date(900) }, { scriptName: "den" }),
    ];
    expect(dropped.map((i) => keptTrace(i, HARNESS))).toEqual(dropped.map(() => null));
  });
});

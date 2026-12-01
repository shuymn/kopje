// What the Tail collector (`tail.ts`) keeps of a trace: the harness's alarm invocations (an alarm event carries a
// scheduled time and no cron; a Cron event carries both), with the fields the evaluator reads (`evaluate.mjs`) and the
// harness's and the kernel's own log entries. A fetch or JS RPC trace of the harness that carries such an entry, or is
// the Store's, is kept too, as `kind: "other"`: the evaluator binds no path to it, and fails a path when one carries an
// entry of its run or started during one of its alarms; the driver's Tail probe is one.

export type TraceRow = {
  eventTimestamp: number | null;
  scheduledTime: number | null;
  cpuTime: unknown;
  wallTime: unknown;
  outcome: string;
  truncated: boolean;
  scriptVersionId: string | null;
  durableObjectId: string | null;
  logs: Record<string, unknown>[];
  kind?: "other";
  // For a measure's diagnostic: what the platform delivered (the event's type and keys, the entrypoint and execution
  // model) and each kept entry's log timestamp.
  source?: { event: string; keys: string[]; entrypoint: string | null; executionModel: string | null };
  logTimes?: number[];
  // How many log lines the trace carried before the collector kept only its own entries.
  logCount?: number;
};

// The event's type, without its headers or query: "alarm", "fetch <method> <path>", "jsrpc <method>" or its keys.
function eventOf(event: NonNullable<TraceItem["event"]>): string {
  if ("request" in event) {
    let path = "?";
    try {
      path = new URL(event.request.url).pathname;
    } catch {
      // Left unknown.
    }
    return `fetch ${event.request.method} ${path}`;
  }
  if ("rpcMethod" in event) {
    return `jsrpc ${event.rpcMethod}`;
  }
  return "scheduledTime" in event && !("cron" in event) ? "alarm" : Object.keys(event).toSorted().join(",");
}

const KEPT_EVENTS = /^(?:bench\.|kopje\.store\.upgrade\.)/;

// The entry a log line carries: the object console.log was given, or the JSON text of one.
function entryOf(message: unknown): Record<string, unknown> | null {
  const first: unknown = Array.isArray(message) ? message[0] : message;
  let value: unknown = first;
  if (typeof first === "string") {
    try {
      value = JSON.parse(first);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry["event"] === "string" && KEPT_EVENTS.test(entry["event"]) ? entry : null;
}

// The row kept of `item`: an alarm invocation of `harness`, or another fetch or JS RPC trace of it that carries a kept
// entry; null otherwise.
export function keptTrace(item: TraceItem, harness: string): TraceRow | null {
  const event = item.event;
  if (item.scriptName !== harness || event === null) {
    return null;
  }
  const kept = item.logs.flatMap((log) => {
    const entry = entryOf(log.message);
    return entry === null ? [] : [{ entry, at: log.timestamp }];
  });
  const alarm = "scheduledTime" in event && !("cron" in event);
  // Another event of the harness is kept when it carries a kept entry, and any of the Store's (a durable object's), logless
  // or not: one that started during a measured alarm took that alarm's CPU from then on.
  const other = "request" in event || "rpcMethod" in event;
  if (!alarm && (!other || (kept.length === 0 && item.executionModel !== "durableObject"))) {
    return null;
  }
  const scheduled: unknown = alarm ? event.scheduledTime : null;
  return {
    eventTimestamp: item.eventTimestamp,
    scheduledTime: scheduled instanceof Date ? scheduled.getTime() : typeof scheduled === "number" ? scheduled : null,
    cpuTime: item.cpuTime,
    wallTime: item.wallTime,
    outcome: item.outcome,
    truncated: item.truncated,
    scriptVersionId: item.scriptVersion?.id ?? null,
    durableObjectId: item.durableObjectId ?? null,
    logs: kept.map((k) => k.entry),
    ...(alarm ? {} : { kind: "other" as const }),
    source: {
      event: eventOf(event),
      keys: Object.keys(event).toSorted(),
      entrypoint: item.entrypoint ?? null,
      executionModel: item.executionModel ?? null,
    },
    logTimes: kept.map((k) => k.at),
    logCount: item.logs.length,
  };
}

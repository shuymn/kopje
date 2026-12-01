// What the Tail collector (`tail.ts`) keeps of a trace: the harness's alarm invocations (an alarm event carries a
// scheduled time and no cron; a Cron event carries both), with the fields the evaluator reads (`evaluate.mjs`) and the
// harness's and the kernel's own log entries. A fetch or JS RPC trace of the harness that carries such an entry is kept
// too, as `kind: "other"`: the evaluator binds no path to it, and a measure's diagnostic shows it (an entry the
// platform attributed to another event than the alarm that logged it).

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
};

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
  const logs = item.logs.map((log) => entryOf(log.message)).filter((entry) => entry !== null);
  if (!("scheduledTime" in event) || "cron" in event) {
    const other = "request" in event || "rpcMethod" in event;
    return other && logs.length > 0
      ? {
          eventTimestamp: item.eventTimestamp,
          scheduledTime: null,
          cpuTime: item.cpuTime,
          wallTime: item.wallTime,
          outcome: item.outcome,
          truncated: item.truncated,
          scriptVersionId: item.scriptVersion?.id ?? null,
          durableObjectId: item.durableObjectId ?? null,
          logs,
          kind: "other",
        }
      : null;
  }
  const scheduled: unknown = event.scheduledTime;
  return {
    eventTimestamp: item.eventTimestamp,
    scheduledTime: scheduled instanceof Date ? scheduled.getTime() : typeof scheduled === "number" ? scheduled : null,
    cpuTime: item.cpuTime,
    wallTime: item.wallTime,
    outcome: item.outcome,
    truncated: item.truncated,
    scriptVersionId: item.scriptVersion?.id ?? null,
    durableObjectId: item.durableObjectId ?? null,
    logs,
  };
}

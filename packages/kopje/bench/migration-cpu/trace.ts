// What the Tail collector (`tail.ts`) keeps of a trace: only the harness's alarm invocations (an alarm event carries a
// scheduled time and no cron; a Cron event carries both), with the fields the evaluator reads (`evaluate.mjs`) and the
// harness's and the kernel's own log entries.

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

// The row kept of `item`, or null when it is not an alarm invocation of `harness`.
export function keptTrace(item: TraceItem, harness: string): TraceRow | null {
  const event = item.event;
  if (item.scriptName !== harness || event === null || !("scheduledTime" in event) || "cron" in event) {
    return null;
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
    logs: item.logs.map((log) => entryOf(log.message)).filter((entry) => entry !== null),
  };
}

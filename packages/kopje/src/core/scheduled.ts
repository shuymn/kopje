import type { MediaRow, NewStatus, StatusRecord } from "./model";
import type { QuoteRefusal } from "./quotes";

// A local account's scheduled statuses (the scheduled_statuses table), and what CoreStore is asked to do with them.

// A status to publish at `scheduledAt`, as params_json keeps it. `idempotency` is the Idempotency-Key it was
// scheduled with.
export type ScheduledParams = { status: NewStatus; idempotency: string | null };

export type ScheduledRecord = ScheduledParams & { id: string; scheduled_at: number; media: MediaRow[] };

// `read` answers the account's scheduled statuses, or the one of `id`. `publish` creates every status due at `now`
// and tells of the polls that ended by then.
export type ScheduledAction =
  | ({ kind: "create"; accountId: string; scheduledAt: number } & ScheduledParams)
  | { kind: "read"; accountId: string; id: string | null }
  | { kind: "update"; accountId: string; id: string; scheduledAt: number }
  | { kind: "delete"; accountId: string; id: string }
  | { kind: "publish"; now: number };

export type ScheduledOutcome = { scheduled: ScheduledRecord[]; published: StatusRecord[] };

// "limit" past MAX_SCHEDULED_STATUSES.
export type ScheduledRefusal = "missing" | "media" | "limit" | QuoteRefusal;

export const MAX_SCHEDULED_STATUSES = 300;

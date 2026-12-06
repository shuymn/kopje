import { selectSql } from "../db/columns";
import { MEDIA_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { isoTimeSql, storedApplicationId } from "../platform/stored-bounds";
import { type Page, type PageQuery, presentFor } from "./accounts";
import { recordOutbound } from "./activities";
import { admit, admittedPage, ARRAY_ANSWER_BYTES } from "./answer-budget";
import {
  type ApiVisibility,
  API_VISIBILITIES,
  availableSql,
  QUOTE_POLICY_NAMES,
  type QuotePolicyName,
  scheduledOwnSql,
} from "./audience";
import { type UserContext, userReadOperation, type UserViewer, userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { instanceOrigin } from "./instance-domain";
import { DETACHED_GRACE_MS } from "./media";
import { gcAtSet } from "./media-gc";
import {
  mentionGateOperation,
  type MentionGateInput,
  type ResolvedAddress,
  selectAddresses,
} from "./mention-addresses";
import { writeOperation } from "./operation";
import { checkPoll, isPollInput, type PollInput } from "./polls";
import { type Doorbell, withDoorbell } from "./remote-actors";
import { MAX_STATUS_MEDIA } from "./status-bounds";
import { isPlayable, type MediaAttachment, type MediaRow, presentMedia, type Status } from "./status-presenter";
import { MEDIA_COLUMN_MAP } from "./status-rows";
import {
  convertedPost,
  type CreateStatusInput,
  type CreateStatusResult,
  isPrepared,
  keyCutoff,
  keyedStatusId,
  keyFreshSql,
  mediaToAttach,
  ownStatusByKey,
  type PostInput,
  postNow,
  postTargetsOf,
  preparedText,
  preparePost,
  refusedPost,
  TOO_LONG,
  trialPost,
  writePost,
} from "./statuses";
import { ABOVE_EVERY_ID, BELOW_EVERY_ID, statusCursor } from "./windows";

// Scheduled statuses (Mastodon 4.5's ScheduledStatus, PostStatusService#schedule_status! and
// PublishScheduledStatusWorker): the owner's alone until published (R26), and published in the transaction that
// deletes it, so once.

// ScheduledStatus::TOTAL_LIMIT, DAILY_LIMIT and MINIMUM_OFFSET.
export const TOTAL_LIMIT = 300;
export const DAILY_LIMIT = 25;
const MINIMUM_OFFSET_MS = 5 * 60 * 1000;

// RES-1. Only allowed_mentions may be as long as the request, so a document past it is refused as "Record invalid".
export const MAX_PARAMS_BYTES = 128 * 1024;

// At most this many scheduled statuses are published per cron run (RES-6), each in its own transaction.
export const PUBLISH_ROUND = 25;

// REST::ScheduledStatusSerializer's params, as PostStatusService#scheduled_options keeps them; ids, and a poll's
// expires_in, are strings, as a form sends them. application_id: docs/mastodon-deviations.md, "Instance and apps".
type ScheduledParams = {
  text: string;
  poll: ScheduledPoll | null;
  media_ids: string[] | null;
  sensitive: boolean | null;
  spoiler_text: string;
  visibility: ApiVisibility | null;
  language: string | null;
  scheduled_at: null;
  in_reply_to_id: string | null;
  application_id: string | null;
  idempotency: null;
  with_rate_limit: false;
  allowed_mentions: string[] | null;
  quoted_status_id: string | null;
  quote_approval_policy: QuotePolicyName;
};

type ScheduledPoll = { options: string[]; expires_in: string; multiple: boolean; hide_totals: boolean };

export type ScheduledStatus = {
  id: string;
  scheduled_at: string | null;
  params: ScheduledParams;
  media_attachments: MediaAttachment[];
};

type ScheduledRow = { id: string; scheduled_at: string | null; params: string | null };

// The CHECK passes a BLOB and a NUL (json_valid stops at it), on each of which JSON.parse throws.
export function paramsPastBoundSql(params: string): string {
  return `typeof(${params}) <> 'text' OR instr(CAST(${params} AS BLOB), x'00') > 0`;
}

export function paramsReadSql(params: string): string {
  return `CASE WHEN NOT (${paramsPastBoundSql(params)}) THEN ${params} END`;
}

// The CHECK of 0011 passes a value strftime cannot read, and its length() stops at a NUL, so such a value is judged by
// its bytes in SQL and never reaches JavaScript.
const COLUMNS = `ss.id, ${isoTimeSql("ss.scheduled_at")} AS scheduled_at, ${paramsReadSql("ss.params")} AS params`;

// A scheduled status whose params are unreadable is left out of the list and not found, and still deleted when due.
export function storedParams(text: string | null): Record<string, unknown> | null {
  if (text === null) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function presentScheduled(
  db: Db,
  row: ScheduledRow,
  params: Record<string, unknown> | null = storedParams(row.params),
): ScheduledStatus | undefined {
  if (params === null) {
    return undefined;
  }
  const media = db.all<MediaRow>(
    `SELECT ${selectSql(MEDIA_COLUMN_MAP)} FROM media_attachments m WHERE m.scheduled_status_id = ?
			ORDER BY m.position, m.id LIMIT ${MAX_STATUS_MEDIA}`,
    row.id,
  );
  const origin = media.some((m) => isPlayable(m.type)) ? instanceOrigin(db) : null;
  return {
    id: row.id,
    scheduled_at: row.scheduled_at,
    params: params as ScheduledParams,
    media_attachments: media.map((row) => presentMedia(row, origin)),
  };
}

function ownScheduled(db: Db, viewerId: string, id: string): ScheduledRow | undefined {
  return db.first<ScheduledRow>(
    `SELECT ${COLUMNS} FROM scheduled_statuses ss WHERE ss.id = ?1 AND ${scheduledOwnSql("ss", "?2")}`,
    id,
    viewerId,
  );
}

// A restored row has only schema validation. A row without a quote policy has nobody, the policy it was scheduled with.
function readParams(text: string | null): ScheduledParams | null {
  const p = storedParams(text);
  if (p === null) {
    return null;
  }
  const optional = (value: unknown, type: string) => value === null || typeof value === type;
  const valid =
    typeof p.text === "string" &&
    typeof p.spoiler_text === "string" &&
    optional(p.sensitive, "boolean") &&
    optional(p.language, "string") &&
    optional(p.in_reply_to_id, "string") &&
    (p.visibility === null || API_VISIBILITIES.includes(p.visibility as ApiVisibility)) &&
    (p.media_ids === null || (Array.isArray(p.media_ids) && p.media_ids.every((id) => typeof id === "string"))) &&
    (p.poll === null || p.poll === undefined || isScheduledPoll(p.poll)) &&
    (p.quote_approval_policy === undefined ||
      QUOTE_POLICY_NAMES.includes(p.quote_approval_policy as QuotePolicyName)) &&
    (p.quoted_status_id === undefined || optional(p.quoted_status_id, "string")) &&
    (p.allowed_mentions === undefined ||
      p.allowed_mentions === null ||
      (Array.isArray(p.allowed_mentions) && p.allowed_mentions.every((id) => typeof id === "string")));
  return valid
    ? ({
        ...p,
        poll: p.poll ?? null,
        quote_approval_policy: p.quote_approval_policy ?? "nobody",
        quoted_status_id: p.quoted_status_id ?? null,
        allowed_mentions: p.allowed_mentions ?? null,
      } as ScheduledParams)
    : null;
}

function isScheduledPoll(value: unknown): value is ScheduledPoll {
  const poll = value as Record<string, unknown>;
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray(poll.options) &&
    poll.options.every((option) => typeof option === "string") &&
    typeof poll.expires_in === "string" &&
    typeof poll.multiple === "boolean" &&
    typeof poll.hide_totals === "boolean"
  );
}

function pollParams(poll: PollInput | undefined): ScheduledPoll | null {
  return poll === undefined
    ? null
    : {
        options: poll.options,
        expires_in: String(poll.expiresIn),
        multiple: poll.multiple,
        hide_totals: poll.hideTotals,
      };
}

function paramsOf(
  input: PostInput,
  media: readonly string[],
  inReplyToId: string | null,
  quotedStatusId: string | null,
  quotePolicy: QuotePolicyName,
  applicationId: string | null,
): ScheduledParams {
  return {
    text: input.text,
    poll: pollParams(input.poll),
    media_ids: media.length === 0 ? null : [...media],
    sensitive: input.sensitive ?? null,
    spoiler_text: input.spoilerText,
    visibility: input.visibility ?? null,
    language: input.language ?? null,
    scheduled_at: null,
    in_reply_to_id: inReplyToId,
    application_id: applicationId,
    idempotency: null,
    with_rate_limit: false,
    allowed_mentions: input.allowedMentions ?? null,
    quoted_status_id: quotedStatusId,
    quote_approval_policy: quotePolicy,
  };
}

// The author's defaults apply at publication, as PostStatusService applies them when the worker runs.
function postOf(params: ScheduledParams, now: number): PostInput | null {
  const poll =
    params.poll === null
      ? undefined
      : checkPoll({
          options: params.poll.options,
          expiresIn: params.poll.expires_in,
          multiple: params.poll.multiple,
          hideTotals: params.poll.hide_totals,
        });
  if (poll !== undefined && !isPollInput(poll)) {
    return null;
  }
  return {
    ...(poll === undefined ? {} : { poll }),
    text: params.text,
    visibility: params.visibility ?? undefined,
    spoilerText: params.spoiler_text,
    sensitive: params.sensitive ?? undefined,
    inReplyToId: params.in_reply_to_id ?? undefined,
    language: params.language ?? undefined,
    mediaIds: params.media_ids ?? [],
    quotePolicy: params.quote_approval_policy,
    ...(params.quoted_status_id === null ? {} : { quotedStatusId: params.quoted_status_id }),
    ...(params.allowed_mentions === null ? {} : { allowedMentions: params.allowed_mentions }),
    now,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ScheduledStatus's validations, in Mastodon's order and with its messages; the UTC day is scheduled_at::date.
function scheduleErrors(db: Db, accountId: string, at: string, now: number, except: string | null): string[] {
  const errors: string[] = [];
  if (Date.parse(at) <= now + MINIMUM_OFFSET_MS) {
    errors.push("Scheduled at date must be in the future");
  }
  const total =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM scheduled_statuses ss
				WHERE ${scheduledOwnSql("ss", "?1")} AND ss.id IS NOT ?2 LIMIT ?3)`,
      accountId,
      except,
      TOTAL_LIMIT,
    )?.n ?? 0;
  if (total >= TOTAL_LIMIT) {
    errors.push(`You have exceeded the limit of ${TOTAL_LIMIT} scheduled posts`);
  }
  const day = Date.parse(`${at.slice(0, 10)}T00:00:00.000Z`);
  const daily =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM scheduled_statuses ss INDEXED BY scheduled_statuses_account_time
				WHERE ${scheduledOwnSql("ss", "?1")} AND ss.scheduled_at >= ?2 AND ss.scheduled_at < ?3 AND ss.id IS NOT ?4
				LIMIT ?5)`,
      accountId,
      iso(day),
      iso(day + DAY_MS),
      except,
      DAILY_LIMIT,
    )?.n ?? 0;
  if (daily >= DAILY_LIMIT) {
    errors.push(`You have exceeded the limit of ${DAILY_LIMIT} scheduled posts for today`);
  }
  return errors;
}

function invalid(errors: string[]): { status: "invalid"; error: string } {
  return { status: "invalid", error: `Validation failed: ${errors.join(", ")}` };
}

function releaseKey(db: Db, accountId: string, key: string): void {
  db.run("UPDATE statuses SET client_key = NULL WHERE account_id = ?1 AND client_key = ?2", accountId, key);
  db.run("UPDATE scheduled_statuses SET client_key = NULL WHERE account_id = ?1 AND client_key = ?2", accountId, key);
}

// RES-6.
export function heldFullSql(scheduled: string, media: string): string {
  return `${scheduled} IS NOT NULL
  AND (SELECT count(*) FROM (SELECT 1 FROM media_attachments WHERE scheduled_status_id = ${scheduled} AND id <> ${media}
    LIMIT ${MAX_STATUS_MEDIA})) >= ${MAX_STATUS_MEDIA}`;
}

function removeScheduled(db: Db, id: string, storeNow: number): void {
  db.run(
    `UPDATE media_attachments SET scheduled_status_id = NULL, position = 0, ${gcAtSet("?2")}
		WHERE scheduled_status_id = ?1 AND status_id IS NULL`,
    id,
    iso(storeNow + DETACHED_GRACE_MS),
  );
  db.run("DELETE FROM scheduled_statuses WHERE id = ?", id);
}

function isTime(at: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) && !Number.isNaN(Date.parse(at));
}

// scheduleNow: the request's arrival, so resolving mentions never turns a scheduled post immediate or refuses it.
export type ScheduleInput = CreateStatusInput & {
  scheduledAt?: string | undefined;
  resolved?: ResolvedAddress[] | undefined;
  scheduleNow?: number | undefined;
};

export type ScheduleResult = CreateStatusResult | { status: "scheduled"; value: ScheduledStatus };

function keyedScheduled(db: Db, accountId: string, key: string, now: number): ScheduledStatus | undefined {
  const scheduled = db.first<ScheduledRow>(
    `SELECT ${COLUMNS} FROM scheduled_statuses ss WHERE ${scheduledOwnSql("ss", "?1")} AND ss.client_key = ?2
			AND ${keyFreshSql("ss.created_at", "?3")}`,
    accountId,
    key,
    keyCutoff(now),
  );
  return scheduled === undefined ? undefined : presentScheduled(db, scheduled);
}

function schedules(scheduledAt: string | undefined, scheduleNow: number): scheduledAt is string {
  return scheduledAt !== undefined && Date.parse(scheduledAt) > scheduleNow;
}

// PostStatusService, with or without scheduled_at. An Idempotency-Key answers within IDEMPOTENCY_MS across statuses and
// scheduled statuses alike, so a key that reserved a scheduled status is never posted twice.
export const postStatus = userWriteOperation.atStoreTime("storeNow")<
  ScheduleInput & { storeNow: number },
  ScheduleResult & { jobsPending?: true }
>(withDoorbell(postOrSchedule));

function postOrSchedule(
  doorbell: Doorbell,
  db: Db,
  input: ScheduleInput & { storeNow: number },
  caller: UserViewer,
  viewer: UserContext,
): ScheduleResult {
  const { accountId } = caller;
  // AUTH-6: the app of the credential, which the Worker cannot name.
  const applicationId = storedApplicationId(caller.client.id);
  const targets = postTargetsOf(db, accountId, input);
  if (targets !== "ok") {
    return { status: targets };
  }
  if (input.scheduledAt !== undefined && !isTime(input.scheduledAt)) {
    return { status: "invalid", error: "Record invalid" };
  }
  if (input.idempotencyKey !== undefined) {
    const status: Status | null = ownStatusByKey(db, viewer, input.idempotencyKey, input.present, input.now);
    if (status !== null) {
      return { status: "ok", value: status };
    }
    const shown = keyedScheduled(db, accountId, input.idempotencyKey, input.now);
    if (shown !== undefined) {
      return { status: "scheduled", value: shown };
    }
    releaseKey(db, accountId, input.idempotencyKey);
  }
  const { resolved = [], scheduleNow = input.now, ...sentPost } = input;
  const post = convertedPost(sentPost);
  if (post === null) {
    return { status: "invalid", error: TOO_LONG };
  }
  if (!schedules(post.scheduledAt, scheduleNow)) {
    return postNow(db, viewer, post, applicationId, input.storeNow, resolved, doorbell);
  }
  const scheduledAt = post.scheduledAt;
  // As PostStatusService#schedule_status!: allowed_mentions is kept in the params and checked at publication.
  const prepared = preparePost(
    db,
    accountId,
    { ...post, allowedMentions: undefined },
    null,
    input.storeNow,
    resolved,
    doorbell,
  );
  if (!isPrepared(prepared)) {
    return refusedPost(db, prepared, presentFor(input.present, accountId));
  }
  const errors = scheduleErrors(db, accountId, scheduledAt, scheduleNow, null);
  if (errors.length > 0) {
    return invalid(errors);
  }
  const params = JSON.stringify(
    paramsOf(
      post,
      prepared.media,
      prepared.parent?.id ?? null,
      prepared.quoted?.id ?? null,
      input.quotePolicy ?? prepared.author.default_quote_policy,
      applicationId,
    ),
  );
  if (new TextEncoder().encode(params).length > MAX_PARAMS_BYTES) {
    return { status: "invalid", error: "Record invalid" };
  }
  if (
    !trialPost(
      db,
      accountId,
      {
        ...post,
        objectId: crypto.randomUUID(),
        applicationId,
      },
      prepared,
    )
  ) {
    return { status: "invalid", error: TOO_LONG };
  }
  // Params past the trigger's bound are refused as the schema's are (JSON.stringify writes none).
  const row = db.first<ScheduledRow>(
    `INSERT INTO scheduled_statuses (id, account_id, scheduled_at, params, client_key, created_at)
		SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT (${paramsPastBoundSql("?4")}) RETURNING id, scheduled_at, params`,
    allocateLocalId(db, input.now),
    accountId,
    scheduledAt,
    params,
    input.idempotencyKey ?? null,
    iso(input.now),
  );
  if (row === undefined) {
    return { status: "invalid", error: "Record invalid" };
  }
  db.run(
    `UPDATE media_attachments INDEXED BY ${MEDIA_ID_INDEX}
		SET scheduled_status_id = ?1, ${gcAtSet("NULL")},
			position = (SELECT j.key FROM json_each(?2) j WHERE j.value = media_attachments.id)
		WHERE id IN (SELECT value FROM json_each(?2))`,
    row.id,
    JSON.stringify(prepared.media),
  );
  const value = presentScheduled(db, row);
  if (value === undefined) {
    throw new Error("the scheduled status was written with unreadable params");
  }
  return { status: "scheduled", value };
}

// Advisory: postStatus judges every check again where it writes.
export const postMentionGate = mentionGateOperation<
  MentionGateInput &
    Pick<
      ScheduleInput,
      "text" | "spoilerText" | "inReplyToId" | "quotedStatusId" | "mediaIds" | "scheduledAt" | "idempotencyKey"
    >
>((db, input, { accountId }, domain) => {
  if (postTargetsOf(db, accountId, input) !== "ok") {
    return null;
  }
  if (input.scheduledAt !== undefined && !isTime(input.scheduledAt)) {
    return null;
  }
  const key = input.idempotencyKey;
  if (
    key !== undefined &&
    (keyedStatusId(db, accountId, key, input.now) !== null ||
      keyedScheduled(db, accountId, key, input.now) !== undefined)
  ) {
    return null;
  }
  const post = convertedPost(input);
  if (post === null || !Array.isArray(mediaToAttach(db, accountId, post.mediaIds, null, input.now))) {
    return null;
  }
  if (
    schedules(post.scheduledAt, input.now) &&
    scheduleErrors(db, accountId, post.scheduledAt, input.now, null).length > 0
  ) {
    return null;
  }
  return selectAddresses(db, preparedText(post.text), accountId, domain);
});

export const SCHEDULED_PAGE = { limit: 20, max: 40 };

// to_a_paginated_by_id, within ANSWER_BYTES (RES-3); the Link header passes over unreadable rows as Mastodon's passes
// over absent ones.
export const listScheduled = userReadOperation<{ page: PageQuery }, Page<ScheduledStatus>>(
  (db, { page }, { accountId }) => {
    const ascending = page.minId !== undefined;
    const ids = db
      .all<{ id: string }>(
        `SELECT ss.id FROM scheduled_statuses ss
				WHERE ${scheduledOwnSql("ss", "?1")} AND ss.id < coalesce(?2, '${ABOVE_EVERY_ID}')
					AND ss.id > coalesce(?3, '${BELOW_EVERY_ID}')
				ORDER BY ss.id ${ascending ? "ASC" : "DESC"} LIMIT ?4`,
        accountId,
        statusCursor(page.maxId),
        statusCursor(page.minId ?? page.sinceId),
        page.limit,
      )
      .map((row) => row.id);
    if (ascending) {
      ids.reverse();
    }
    function* presented(traversal: readonly string[]): Generator<ScheduledStatus | undefined> {
      for (const id of traversal) {
        const row = ownScheduled(db, accountId, id);
        yield row === undefined ? undefined : presentScheduled(db, row);
      }
    }
    return admittedPage(
      { rows: ids, newest: ids[0] ?? null, oldest: ids.at(-1) ?? null, cut: ids.length >= page.limit },
      ascending,
      (id) => id,
      (traversal) => admit(presented(traversal), ARRAY_ANSWER_BYTES, true),
    );
  },
);

export const getScheduled = userReadOperation<{ id: string }, ScheduledStatus | null>((db, { id }, { accountId }) => {
  const row = ownScheduled(db, accountId, id);
  return (row === undefined ? undefined : presentScheduled(db, row)) ?? null;
});

export type UpdateScheduledResult =
  | { status: "ok"; value: ScheduledStatus }
  | { status: "not_found" }
  | { status: "invalid"; error: string };

export const updateScheduled = userWriteOperation<
  { id: string; scheduledAt: string | null | undefined; now: number },
  UpdateScheduledResult
>((db, input, { accountId }) => {
  const row = ownScheduled(db, accountId, input.id);
  const params = row === undefined ? null : storedParams(row.params);
  if (row === undefined || params === null) {
    return { status: "not_found" };
  }
  const at = input.scheduledAt === undefined ? row.scheduled_at : input.scheduledAt;
  if (at === null || !isTime(at)) {
    return { status: "invalid", error: "Record invalid" };
  }
  const errors = scheduleErrors(db, accountId, at, input.now, row.id);
  if (errors.length > 0) {
    return invalid(errors);
  }
  // A new time is a new schedule: failed attempts at the old one no longer count.
  db.run(
    "UPDATE scheduled_statuses SET scheduled_at = ?, attempts = 0, next_attempt_at = NULL WHERE id = ?",
    at,
    row.id,
  );
  const value = presentScheduled(db, { ...row, scheduled_at: at }, params);
  return value === undefined ? { status: "not_found" } : { status: "ok", value };
});

// Uploads are detached, as Mastodon nullifies them.
export const deleteScheduled = userWriteOperation.atStoreTime("now")<{ id: string; now: number }, boolean>((
  db,
  input,
  { accountId },
) => {
  const row = ownScheduled(db, accountId, input.id);
  if (row === undefined) {
    return false;
  }
  removeScheduled(db, row.id, input.now);
  return true;
});

// ---- Publication (the cron, jobs/scheduled.ts).

export const MAX_ATTEMPTS = 5;
export const RETRY_DELAYS_MS = [5, 15, 60, 240].map((minutes) => minutes * 60 * 1000);

// Declared a write, so the Store refuses it in maintenance and readonly, and what is due waits.
export const dueScheduled = writeOperation<{ now: number; limit: number }, string[]>((db, { now, limit }) => {
  const cap = Math.min(limit, PUBLISH_ROUND);
  const fresh = db
    .all<{ id: string }>(
      "SELECT id FROM scheduled_statuses WHERE attempts = 0 AND scheduled_at <= ? ORDER BY scheduled_at, id LIMIT ?",
      iso(now),
      cap,
    )
    .map((row) => row.id);
  const retries =
    fresh.length >= cap
      ? []
      : db
          .all<{ id: string }>(
            `SELECT id FROM scheduled_statuses WHERE attempts > 0 AND next_attempt_at <= ?
						ORDER BY next_attempt_at, id LIMIT ?`,
            iso(now),
            cap - fresh.length,
          )
          .map((row) => row.id);
  return [...fresh, ...retries];
});

export type Failure = { status: "gone" } | { status: "retry"; attempts: number } | { status: "dropped" };

export const recordPublishFailure = writeOperation.atStoreTime("storeNow")<
  { id: string; now: number; storeNow: number },
  Failure
>((db, { id, now, storeNow }) => {
  const row = db.first<{ attempts: number }>("SELECT attempts FROM scheduled_statuses WHERE id = ?", id);
  if (row === undefined) {
    return { status: "gone" };
  }
  const attempts = row.attempts + 1;
  const delay = RETRY_DELAYS_MS[attempts - 1];
  if (attempts >= MAX_ATTEMPTS || delay === undefined) {
    removeScheduled(db, id, storeNow);
    return { status: "dropped" };
  }
  db.run(
    "UPDATE scheduled_statuses SET attempts = ?, next_attempt_at = ? WHERE id = ?",
    attempts,
    iso(now + delay),
    id,
  );
  return { status: "retry", attempts };
});

export type Publication =
  | { status: "gone" }
  | { status: "published"; statusId: string }
  | {
      status: "dropped";
      reason: "unavailable" | "params" | "reply_not_found" | "quote_not_found" | "invalid" | "unexpected_mentions";
    };

// As PublishScheduledStatusWorker: a post that no longer passes is dropped, and the status is created at publication
// (PostStatusService does not take the scheduled time).
export const publishScheduled = writeOperation.atStoreTime("storeNow")<
  { id: string; now: number; storeNow: number; objectId: string },
  Publication
>((db, { id, now, storeNow, objectId }) => {
  const row = db.first<PublishRow>(
    `SELECT ss.account_id, ${paramsReadSql("ss.params")} AS params,
				CASE WHEN ${keyFreshSql("ss.created_at", "?3")} THEN ss.client_key END AS client_key,
				${availableSql("ss.account_id")} AS available
			FROM scheduled_statuses ss WHERE ss.id = ?1
				AND (ss.attempts = 0 AND ss.scheduled_at <= ?2 OR ss.attempts > 0 AND ss.next_attempt_at <= ?2)`,
    id,
    iso(now),
    keyCutoff(now),
  );
  if (row === undefined) {
    return { status: "gone" };
  }
  const publication = publish(db, id, row, now, storeNow, objectId);
  removeScheduled(db, id, storeNow);
  return publication;
});

type PublishRow = { account_id: string; params: string | null; client_key: string | null; available: number };

function publish(db: Db, id: string, row: PublishRow, now: number, storeNow: number, objectId: string): Publication {
  if (row.available !== 1) {
    return { status: "dropped", reason: "unavailable" };
  }
  const params = readParams(row.params);
  if (params === null) {
    return { status: "dropped", reason: "params" };
  }
  const input = postOf(params, now);
  if (input === null) {
    return { status: "dropped", reason: "invalid" };
  }
  // Judged again at publication, the quote included (R36).
  const prepared = preparePost(db, row.account_id, input, id, storeNow);
  if (!isPrepared(prepared)) {
    return { status: "dropped", reason: prepared.status };
  }
  // The key is unique per account among statuses; one already taken is left off rather than refuse the post.
  const keyTaken =
    row.client_key !== null &&
    db.first(
      "SELECT 1 AS taken FROM statuses WHERE account_id = ? AND client_key = ?",
      row.account_id,
      row.client_key,
    ) !== undefined;
  const { id: statusId, activities } = writePost(
    db,
    row.account_id,
    {
      ...input,
      idempotencyKey: row.client_key === null || keyTaken ? undefined : row.client_key,
      objectId,
      // A restored row's params hold any JSON: an id the bound refuses publishes the post without an app.
      applicationId: storedApplicationId(params.application_id),
    },
    prepared,
  );
  // RES-3: never refused for its size, since changes after scheduling are not checked again (trialPost).
  for (const activity of activities) {
    recordOutbound(db, row.account_id, activity, input.now);
  }
  return { status: "published", statusId };
}

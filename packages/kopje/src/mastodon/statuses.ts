import { API_VISIBILITIES, type ApiVisibility, QUOTE_POLICY_NAMES, type QuotePolicyName } from "../domain/audience";
import type { UserCredential } from "../domain/auth";
import { parseFocus } from "../domain/media-focus";
import { type MentionGate, remoteAddresses, type ResolvedAddress } from "../domain/mention-addresses";
import { checkPoll, isPollInput, type PollInput } from "../domain/polls";
import type { Refresh } from "../domain/reply-walk-reads";
import { blankText, exceedsRawLength, MAX_STATUS_CHARACTERS, statusLength } from "../domain/status-text";
import {
  type Acted,
  MAX_STATUSES_BY_ID,
  type MediaAttributes,
  TOO_LONG,
  UNEXPECTED_MENTIONS,
  type Viewed,
} from "../domain/statuses";
import { envInMaintenance } from "../platform/config";
import { railsBlank } from "../platform/rails-blank";
import { StoreUnavailableError, WRITE_REFUSALS } from "../platform/store-errors";
import { storedText } from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { sha256Hex } from "../security/tokens";
import {
  type ApiContext,
  type ApiDeps,
  type ApiHandler,
  authorized,
  optionalCredential,
  present,
  refuseAfterAuth,
  requestJobsSoon,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { mastodonError, recordNotFound } from "./errors";
import { descriptionProblem, sweepSoon, THUMBNAIL_MUST_BE_BLANK, thumbnailSent } from "./media";
import { pageQuery, pageResponse } from "./pagination";
import { type Params, parseBoolean } from "./params";

// /api/v1/statuses: posting, editing, deleting, the per-status reads, favourite, reblog and bookmark, pins and
// conversation mutes.
// Requests are checked here as Mastodon's controllers and validators do; the Store authorizes and decides. A post or an
// edit whose text names an address on another host first asks the Store's mention gate, then resolves the unknown
// addresses it answers before the write (resolvedMentions, domain/mention-addresses.ts).

const FORBIDDEN = () => mastodonError(403, "This action is not allowed");
const REPLY_NOT_FOUND = () => mastodonError(404, "The post you are trying to reply to does not appear to exist.");
// StatusesController#set_quoted_status: any failure, a status R36 refuses included.
const QUOTE_NOT_FOUND = () => mastodonError(404, "The post you are trying to quote does not appear to exist.");

const MAX_MEDIA_ATTACHMENTS = 4;
// Mastodon's media_attachments.validations.too_many.
const TOO_MANY_FILES = "Cannot attach more than 4 files";

// ISO 639 codes, optionally with a region or script (zh-TW, zh-Hant). Anything else is ignored, as Mastodon does.
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

// A parameter Mastodon reads with `present?`: undefined when absent or blank (railsBlank).
function presentParam(value: string | undefined): string | undefined {
  return value === undefined || railsBlank(value) ? undefined : value;
}

function statusId(c: ApiContext): string {
  return c.req.param("id") ?? "";
}

function viewedResponse<T>(c: ApiContext, result: Viewed<T> | Acted<T>): Response {
  switch (result.status) {
    case "ok":
      return c.json(result.value as object);
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return FORBIDDEN();
    case "invalid":
      return mastodonError(422, result.error);
  }
}

// quote_approval_policy as Api::InteractionPoliciesConcern reads it: public, followers or nobody; absent or blank
// (`presence`) is
// none (the author's default on posting, the status's own policy on an edit); anything else is null, which Mastodon
// answers with ActiveRecord::RecordInvalid's "Record invalid".
function quotePolicyOf(p: Params): QuotePolicyName | null | undefined {
  const raw = presentParam(p.get("quote_approval_policy"));
  return raw === undefined
    ? undefined
    : QUOTE_POLICY_NAMES.includes(raw as QuotePolicyName)
      ? (raw as QuotePolicyName)
      : null;
}

type Composition = {
  text: string;
  spoilerText: string;
  sensitive?: boolean | undefined;
  language?: string | undefined;
  mediaIds: string[];
  poll?: PollInput;
};

// At most this many choices are read from a request (RES-1); more than MAX_OPTIONS is refused either way.
const MAX_POLL_OPTIONS_READ = 100;

// The poll of a request (poll[options][], poll[expires_in], poll[multiple], poll[hide_totals]), as Mastodon's status
// params permit it (`poll: [:multiple, :hide_totals, :expires_in, options: []]`, statuses_controller.rb:152-157):
// present when any permitted field was sent (PostStatusService#poll_attributes and UpdateStatusService#update_poll!
// take a blank Hash as none), checked as Poll validates it. poll[options] is read only as a list: strong parameters
// drop a scalar `poll[options]`, so `poll[options]=a` is no choice, and with no other field, no poll.
function pollOf(p: Params): PollInput | string | undefined {
  const options = p.list("poll[options]");
  const expiresIn = p.integer("poll[expires_in]");
  const multiple = p.get("poll[multiple]");
  const hideTotals = p.get("poll[hide_totals]");
  if (options === undefined && expiresIn === undefined && multiple === undefined && hideTotals === undefined) {
    return undefined;
  }
  const checked = checkPoll({
    options: (options ?? []).slice(0, MAX_POLL_OPTIONS_READ + 1),
    expiresIn,
    multiple: parseBoolean(multiple),
    hideTotals: parseBoolean(hideTotals),
  });
  return isPollInput(checked) ? checked : checked.error;
}

// What POST and PUT share: text, spoiler, sensitive, language, media and a poll, with Mastodon's request validation:
// the number of media first (PostStatusService#validate_media!'s too_many), then the text, then the poll. Which ids
// are usable is the Store's (statuses.ts mediaToAttach), checked after these. media_ids is read only as a list: strong
// parameters permit `media_ids: []` and drop a scalar (statuses_controller.rb:145), so `media_ids=<id>` is no media,
// which removes an edit's media as an absent list does. An empty entry (a form's `media_ids[]=`) is no id.
function composition(p: Params): Composition | string {
  const text = p.get("status") ?? "";
  const spoilerText = p.get("spoiler_text") ?? "";
  const mediaIds = (p.list("media_ids") ?? []).filter((id) => id !== "");
  if (mediaIds.length > MAX_MEDIA_ATTACHMENTS) {
    return TOO_MANY_FILES;
  }
  // The raw bound comes first, on the values as sent, so over-long input is refused before it is parsed. The counted
  // length is of the pair as stored (Status#prepare_contents strips both before StatusLengthValidator); that of a blank
  // text is the Store's (statuses.ts convertedPost, editStatus): its warning may become the text, whose URLs and
  // mentions count as text, and only the Store knows whether an edited status quotes.
  if (
    exceedsRawLength(text, spoilerText) ||
    (!blankText(text) && statusLength(rubyStrip(text), rubyStrip(spoilerText)) > MAX_STATUS_CHARACTERS)
  ) {
    return TOO_LONG;
  }
  const poll = pollOf(p);
  if (typeof poll === "string") {
    return poll;
  }
  const language = p.get("language");
  return {
    text,
    spoilerText,
    sensitive: parseBoolean(p.get("sensitive")),
    language: language !== undefined && LANGUAGE.test(language) ? language : undefined,
    mediaIds,
    ...(poll === undefined ? {} : { poll }),
  };
}

// scheduled_at as PostStatusService reads it (String#to_datetime): an ISO 8601 date, or date and time, with an
// optional offset (none is UTC). The ISO 8601 UTC time with milliseconds the Store keeps, or null when it is not one
// (Mastodon answers ActiveRecord::RecordInvalid's "Record invalid").
const SCHEDULED_AT =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

function daysIn(year: number, month: number): number {
  return month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;
}

export function parseScheduledAt(raw: string): string | null {
  // The raw bound comes first (RES-1).
  const match = raw.length > 64 ? null : SCHEDULED_AT.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const [, date = "", time = "00:00", seconds = "00", fraction = "", zone] = match;
  const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
  const [hour = 0, minute = 0] = time.split(":").map(Number);
  // As Ruby's DateTime.parse: the calendar date must exist, 24:00:00 is the next day's midnight, second 60 reads as
  // 59, and anything else out of range is invalid. Checked before the offset applies, so no invalid date rolls over.
  const midnight = hour === 24 && minute === 0 && Number(seconds) === 0 && Number(fraction || "0") === 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysIn(year, month) ||
    (hour > 23 && !midnight) ||
    minute > 59 ||
    Number(seconds) > 60
  ) {
    return null;
  }
  const offset =
    zone === undefined || zone.toUpperCase() === "Z"
      ? "Z"
      : `${zone.slice(0, 3)}:${zone.slice(3).replace(":", "") || "00"}`;
  const ms = fraction.padEnd(3, "0").slice(0, 3);
  const clock = midnight ? "00:00:00" : `${time}:${seconds === "60" ? "59" : seconds}`;
  const at = Date.parse(`${date}T${clock}.${ms}${offset}`);
  if (Number.isNaN(at)) {
    return null;
  }
  const iso = new Date(at + (midnight ? 24 * 60 * 60 * 1000 : 0)).toISOString();
  return /^\d{4}-/.test(iso) ? iso : null;
}

// Whether the text a post or an edit composes names an address on another host than the request's (the stored domain,
// WEB-6): the text, or, when it is blank and nothing is quoted (`quoted` false; an edit's quote is the Store's to know),
// the warning, which the Store then takes as the text (statuses.ts convertedPost, editStatus). Within the raw bound.
function hasRemoteAddress(text: string, spoilerText: string, quoted: boolean, host: string): boolean {
  const storedSpoiler = storedText(spoilerText);
  const stored = storedText(text);
  if (exceedsRawLength(stored, storedSpoiler)) {
    return false;
  }
  return (
    remoteAddresses(stored, host).length > 0 ||
    (blankText(text) && !quoted && remoteAddresses(storedSpoiler, host).length > 0)
  );
}

// What a post's or an edit's write takes: the accounts resolved for its text's unknown addresses, the credential and
// `now` (taken after the fetches, engineering.md; the request's own when nothing was fetched), and the request's time
// (`requestNow`, the gate's), at which a post's schedule is judged. Without an address on another host, no gate is
// asked. The gate's authorization failure is answered; a write refusal it answers, its `none`, or any other failure of
// it leaves the addresses as text, and the write decides the request (503 for a refusal).
async function resolvedMentions(
  c: ApiContext,
  deps: ApiDeps,
  remote: boolean,
  gate: (credential: UserCredential, now: number) => Promise<MentionGate>,
): Promise<{ resolved: ResolvedAddress[]; credential: UserCredential; now: number; requestNow: number }> {
  const credential = userCredential(c, deps);
  const requestNow = deps.now();
  const unresolved = { resolved: [], credential, now: requestNow, requestNow };
  if (deps.resolveAddresses === undefined || !remote) {
    return unresolved;
  }
  let answer: MentionGate;
  try {
    answer = await gate(credential, requestNow);
  } catch {
    return unresolved;
  }
  if (answer.status === "refused") {
    return unresolved;
  }
  const start = authorized(answer);
  if (start.kind === "none") {
    return unresolved;
  }
  const resolved = await deps.resolveAddresses(c.env, start);
  return { resolved, credential: userCredential(c, deps), now: deps.now(), requestNow };
}

export const createStatus: ApiHandler = withParams(async (c, deps, p) => {
  // StatusesController#set_thread and #set_quoted_status look a target up only when its id is `present?`.
  const inReplyToId = presentParam(p.get("in_reply_to_id"));
  const quotedStatusId = presentParam(p.get("quoted_status_id"));
  const composed = composition(p);
  const visibility = emptyToUndefined(p.get("visibility"));
  const scheduledRaw = emptyToUndefined(p.get("scheduled_at"));
  const scheduledAt = scheduledRaw === undefined ? undefined : parseScheduledAt(scheduledRaw);
  // The controller resolves the quote policy before PostStatusService validates anything else.
  const quotePolicy = quotePolicyOf(p);
  const problem =
    quotePolicy === null
      ? "Record invalid"
      : typeof composed === "string"
        ? composed
        : scheduledAt === null
          ? "Record invalid"
          : visibility !== undefined && !API_VISIBILITIES.includes(visibility as ApiVisibility)
            ? "Validation failed: Visibility is not included in the list"
            : undefined;
  if (typeof composed === "string" || scheduledAt === null || quotePolicy === null || problem !== undefined) {
    const refused = mastodonError(422, problem ?? "Validation failed");
    if (inReplyToId === undefined && quotedStatusId === undefined) {
      return refuseAfterAuth(c, deps, refused);
    }
    // Mastodon's 404 for the status replied to or quoted comes before any 422 (domain/statuses.ts postTargetsOf); a
    // read, so it is answered in readonly maintenance too. It authenticates as refuseAfterAuth would.
    const credential = userCredential(c, deps);
    const found = authorized(
      await storeCall(c, deps, (s, b) => s.postTargets(b, { credential, inReplyToId, quotedStatusId })),
    );
    return found === "ok" ? refused : found === "reply_not_found" ? REPLY_NOT_FOUND() : QUOTE_NOT_FOUND();
  }
  // The key is stored as the sha256 of all of it, so keys of any length stay distinct (never truncated). It is
  // unique per account (statuses_client_key), and among the account's scheduled statuses.
  const key = emptyToUndefined(c.req.header("idempotency-key")?.trim());
  const idempotencyKey = key === undefined ? undefined : await sha256Hex(key);
  const { resolved, credential, now, requestNow } = await resolvedMentions(
    c,
    deps,
    hasRemoteAddress(composed.text, composed.spoilerText, quotedStatusId !== undefined, new URL(c.req.url).hostname),
    (credential, now) =>
      storeCall(c, deps, (s, b) =>
        s.postMentionGate(b, {
          credential,
          now,
          text: composed.text,
          spoilerText: composed.spoilerText,
          inReplyToId,
          quotedStatusId,
          mediaIds: composed.mediaIds,
          scheduledAt,
          idempotencyKey,
        }),
      ),
  );
  const input = {
    credential,
    ...composed,
    visibility: visibility as ApiVisibility | undefined,
    inReplyToId,
    quotedStatusId,
    quotePolicy,
    // Strong params permit allowed_mentions as an array only: a scalar is dropped (Params#list).
    allowedMentions: p.list("allowed_mentions"),
    idempotencyKey,
    objectId: crypto.randomUUID(),
    now,
    present: present(c),
  };
  // The key is resolved against statuses and scheduled statuses alike; with scheduled_at the answer is a
  // ScheduledStatus, or a Status when the time is not in the future at the request's time (scheduleNow,
  // domain/scheduled-statuses.ts).
  const result = authorized(
    await storeCall(c, deps, (s, b) => s.postStatus(b, { ...input, scheduledAt, resolved, scheduleNow: requestNow })),
  );
  // The collection sync a mentioned account's store asked for, refused or scheduled posts' included, is the job
  // rounds' (federation/collections.ts).
  if (result.jobsPending === true) {
    requestJobsSoon(c, deps);
  }
  switch (result.status) {
    case "ok":
    case "scheduled":
      return c.json(result.value);
    case "reply_not_found":
      return REPLY_NOT_FOUND();
    case "quote_not_found":
      return QUOTE_NOT_FOUND();
    case "invalid":
      return mastodonError(422, result.error);
    case "unexpected_mentions":
      // StatusesController#create rescues UnexpectedMentionsError with the accounts (REST::AccountSerializer).
      return c.json({ error: UNEXPECTED_MENTIONS, unexpected_accounts: result.accounts }, 422);
  }
});

export const editStatus: ApiHandler = withParams(async (c, deps, p) => {
  const composed = composition(p);
  // UpdateStatusService applies description and focus of each entry; an entry with neither changes nothing. Entries
  // for the same attachment collapse to one, the later value of each field winning, before anything is compared.
  const merged = new Map<string, MediaAttributes>();
  // A thumbnail on an entry with an id is refused, as MediaAttachment refuses it on an image (media.ts thumbnailSent).
  let thumbnail = false;
  for (const a of p.objects("media_attributes", { files: ["thumbnail"] })) {
    const focus = parseFocus(a.focus);
    thumbnail ||= a.id !== undefined && thumbnailSent(a.thumbnail);
    if (a.id === undefined || (a.description === undefined && focus === undefined)) {
      continue;
    }
    const previous = merged.get(a.id);
    merged.set(a.id, {
      id: a.id,
      description: a.description ?? previous?.description,
      focus: focus ?? previous?.focus,
    });
  }
  const mediaAttributes = [...merged.values()];
  // Mastodon 4.5.5 (mastodon#37436) takes quote_approval_policy on an edit only when it is sent.
  const quotePolicy = quotePolicyOf(p);
  const problem =
    quotePolicy === null
      ? "Record invalid"
      : typeof composed === "string"
        ? composed
        : (mediaAttributes.map((a) => descriptionProblem(a.description)).find((found) => found !== undefined) ??
          (thumbnail ? THUMBNAIL_MUST_BE_BLANK : undefined));
  if (typeof composed === "string" || quotePolicy === null || problem !== undefined) {
    // Mastodon's 404 for a status that is not the caller's own comes before any 422 (domain/statuses.ts editTarget); a
    // read, so it is answered in readonly maintenance too. It authenticates as refuseAfterAuth would.
    const credential = userCredential(c, deps);
    const found = authorized(await storeCall(c, deps, (s, b) => s.editTarget(b, { credential, id: statusId(c) })));
    return found === "ok" ? mastodonError(422, problem ?? "Validation failed") : recordNotFound();
  }
  const id = statusId(c);
  const { resolved, credential, now } = await resolvedMentions(
    c,
    deps,
    hasRemoteAddress(composed.text, composed.spoilerText, false, new URL(c.req.url).hostname),
    (credential, now) =>
      storeCall(c, deps, (s, b) =>
        s.editMentionGate(b, {
          credential,
          now,
          id,
          text: composed.text,
          spoilerText: composed.spoilerText,
          mediaIds: composed.mediaIds,
        }),
      ),
  );
  const result = await storeCall(c, deps, (s, b) =>
    s.editStatus(b, {
      credential,
      id,
      ...composed,
      mediaAttributes,
      quotePolicy,
      resolved,
      now,
      present: present(c),
    }),
  );
  const edited = authorized(result);
  // As after a post.
  if (edited.jobsPending === true) {
    requestJobsSoon(c, deps);
  }
  return viewedResponse(c, edited);
});

// PUT and PATCH /api/v1/statuses/:id/interaction_policy (Statuses::InteractionPoliciesController#update). The policy
// is checked in the Store, after the status is found (404) and found the viewer's own (403), as Mastodon checks it.
export const updateInteractionPolicy: ApiHandler = withParams(async (c, deps, p) => {
  const quotePolicy = quotePolicyOf(p);
  const credential = userCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) =>
    s.updateInteractionPolicy(b, {
      credential,
      id: statusId(c),
      quotePolicy: quotePolicy === null ? "invalid" : quotePolicy,
      present: present(c),
    }),
  );
  return viewedResponse(c, authorized(result));
});

// Prepare-and-record rounds one DELETE takes at most: another round only when the Delete signed in a round is not the
// one the Store builds when it records it, which an edit of the status cannot cause (the signed Delete names its
// status and author alone), so a client cannot cause it in a loop.
const DELETE_ROUNDS = 3;

// The Delete of a public or unlisted original is LD-signed here, once, with its author's key (VIS-3), before the Store
// records it with the status's removal in one transaction, which first checks it is the Delete of the status as it is
// then (statuses.ts deleteStatus). When it cannot be signed, nothing is written and the DELETE answers 503: the status
// stays, so a later DELETE can still send its proven Delete.
async function deletion(c: ApiContext, deps: Parameters<ApiHandler>[1], deleteMedia: boolean) {
  const id = statusId(c);
  // The credential and its time are taken anew for each Store call, after the awaits before it (the signing included),
  // so a token that expires while the Delete is signed records nothing (docs/engineering.md).
  for (let round = 0; round < DELETE_ROUNDS; round++) {
    const prepared = authorized(
      await storeCall(c, deps, (s, b) => s.prepareDelete(b, { credential: userCredential(c, deps), id })),
    );
    if (prepared.status !== "ok") {
      return prepared;
    }
    const { sign } = prepared.value;
    if ("unsignable" in prepared.value || (sign !== null && deps.signAsAuthor === undefined)) {
      return mastodonError(503, "This status's deletion cannot be signed here");
    }
    let signed: Record<string, unknown> | null = null;
    if (sign !== null) {
      try {
        signed = await deps.signAsAuthor!(c.env, sign);
      } catch {
        return mastodonError(503, "This status's deletion could not be signed; try again");
      }
    }
    const result = authorized(
      await storeCall(c, deps, (s, b) =>
        s.deleteStatus(b, {
          credential: userCredential(c, deps),
          id,
          deleteMedia,
          signed,
          now: deps.now(),
          present: present(c),
        }),
      ),
    );
    if (result.status !== "stale") {
      return result;
    }
  }
  return mastodonError(503, "The status changed while it was being deleted; try again");
}

export const deleteStatus: ApiHandler = withParams(async (c, deps, p) => {
  const deleteMedia = parseBoolean(p.get("delete_media")) ?? false;
  const result = await deletion(c, deps, deleteMedia);
  if (result instanceof Response) {
    return result;
  }
  // delete_media doomed the status's media in the Store; its R2 objects are deleted after the response. The rest of
  // an original's removal is its job's, whose round is asked for (the cron runs one regardless).
  if (deleteMedia && result.status === "ok") {
    sweepSoon(c, deps);
  }
  if (result.status === "ok" && result.jobsPending) {
    requestJobsSoon(c, deps);
  }
  return viewedResponse(c, result);
});

export const getStatus: ApiHandler = async (c, deps) => {
  const credential = optionalCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) =>
    s.getStatus(b, { credential, id: statusId(c), now: deps.now(), present: present(c) }),
  );
  return viewedResponse(c, authorized(result));
};

// GET /api/v1/statuses?id[]= (StatusesController#index): the statuses getStatus would show, in one read. More than
// MAX_STATUSES_BY_ID distinct ids raise Mastodon::ValidationError, which answers 422 with the class's name. id is read
// only as a list: strong parameters permit `id: []` and drop a scalar (statuses_controller.rb:129-131), so `id=<id>`
// asks for no status and answers [].
export const getStatuses: ApiHandler = withParams(async (c, deps, p) => {
  const ids = [...new Set(p.list("id") ?? [])];
  if (ids.length > MAX_STATUSES_BY_ID) {
    return refuseAfterAuth(c, deps, mastodonError(422, "Mastodon::ValidationError"));
  }
  const credential = optionalCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) =>
    s.getStatuses(b, { credential, ids, now: deps.now(), present: present(c) }),
  );
  return c.json(authorized(result));
});

// Seconds a client waits before polling a refresh again (AsyncRefreshesConcern#add_async_refresh_header's retry).
const REFRESH_RETRY_SECONDS = 3;

// GET /api/v1/statuses/:id/context (ContextsController#show): the context, and while a refresh of the status's
// replies runs, Mastodon-Async-Refresh naming it to every reader. A signed-in reader's read of a status the read finds
// due starts one (domain/reply-walks.ts startRepliesRefresh) in a write call of its own, so that the context is served
// while the Store refuses writes: none is made while the env is in maintenance, a Store refusing the write answers
// without a header, and after a start the job rounds are asked for.
export const statusContext: ApiHandler = async (c, deps) => {
  const credential = optionalCredential(c, deps);
  const id = statusId(c);
  const result = authorized(
    await storeCall(c, deps, (s, b) => s.statusContext(b, { credential, id, now: deps.now(), present: present(c) })),
  );
  if (result.status !== "ok") {
    return viewedResponse(c, result);
  }
  const { refresh, refreshDue, ...context } = result.value;
  const shown = refreshDue ? await startRefresh(c, deps, id) : refresh;
  if (shown !== null && shown.status === "running") {
    c.header(
      "Mastodon-Async-Refresh",
      `id="${shown.id}", retry=${REFRESH_RETRY_SECONDS}, result_count=${shown.resultCount}`,
    );
  }
  return c.json(context);
};

async function startRefresh(c: ApiContext, deps: ApiDeps, id: string): Promise<Refresh | null> {
  if (envInMaintenance(c.env)) {
    return null;
  }
  try {
    const started = authorized(
      await storeCall(c, deps, (s, b) => s.startRepliesRefresh(b, { credential: userCredential(c, deps), id })),
    );
    if (started !== null) {
      requestJobsSoon(c, deps);
    }
    return started;
  } catch (error) {
    if (error instanceof StoreUnavailableError && WRITE_REFUSALS.has(error.reason)) {
      return null;
    }
    throw error;
  }
}

export const statusHistory: ApiHandler = async (c, deps) => {
  const credential = optionalCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) =>
    s.statusHistory(b, { credential, id: statusId(c), now: deps.now(), present: present(c) }),
  );
  return viewedResponse(c, authorized(result));
};

export const statusSource: ApiHandler = async (c, deps) => {
  const credential = userCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) => s.statusSource(b, { credential, id: statusId(c) }));
  return viewedResponse(c, authorized(result));
};

type Action =
  | "favourite"
  | "unfavourite"
  | "bookmark"
  | "unbookmark"
  | "pin"
  | "unpin"
  | "muteConversation"
  | "unmuteConversation";

function action(name: Action): ApiHandler {
  return async (c, deps) => {
    const input = { credential: userCredential(c, deps), id: statusId(c), now: deps.now(), present: present(c) };
    const result = await storeCall(c, deps, (s, b) => s[name](b, input));
    return viewedResponse(c, authorized(result));
  };
}

export const favourite = action("favourite");
export const unfavourite = action("unfavourite");
export const bookmark = action("bookmark");
export const unbookmark = action("unbookmark");
// An unboost's Undo and the boost's removal are its job's, whose round is asked for (the cron runs one regardless).
export const unreblog: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), id: statusId(c), now: deps.now(), present: present(c) };
  const result = authorized(await storeCall(c, deps, (s, b) => s.unreblog(b, input)));
  if (result.status === "ok" && result.jobsPending) {
    requestJobsSoon(c, deps);
  }
  return viewedResponse(c, result);
};
// Pins (Statuses::PinsController) and conversation mutes (Statuses::MutesController).
export const pin = action("pin");
export const unpin = action("unpin");
export const muteConversation = action("muteConversation");
export const unmuteConversation = action("unmuteConversation");

export const reblog: ApiHandler = withParams(async (c, deps, p) => {
  const requested = p.get("visibility");
  const visibility = API_VISIBILITIES.includes(requested as ApiVisibility) ? (requested as ApiVisibility) : undefined;
  const credential = userCredential(c, deps);
  const result = await storeCall(c, deps, (s, b) =>
    s.reblog(b, {
      credential,
      id: statusId(c),
      visibility,
      objectId: crypto.randomUUID(),
      now: deps.now(),
      present: present(c),
    }),
  );
  return viewedResponse(c, authorized(result));
});

function interactors(kind: "favourited_by" | "reblogged_by"): ApiHandler {
  return withParams(async (c, deps, p) => {
    const page = pageQuery(p);
    const credential = optionalCredential(c, deps);
    const result = authorized(
      await storeCall(c, deps, (s, b) =>
        s.interactors(b, { credential, id: statusId(c), kind, page, now: deps.now(), present: present(c) }),
      ),
    );
    if (result.status !== "ok") {
      return recordNotFound();
    }
    return pageResponse(c, result.value, page.limit);
  });
}

// GET /api/v1/statuses/:id/quotes (Statuses::QuotesController#index): a token with read:statuses, an app token read as
// anonymous (Mastodon requires no user here); limit 20 by default, at most 40. The Link
// header's bounds are the page's window (statusQuotes), so next is offered whenever the window was full, also for a
// page the rule emptied.
export const statusQuotes: ApiHandler = withParams(async (c, deps, p) => {
  const page = pageQuery(p, 20, 40);
  const credential = optionalCredential(c, deps);
  const result = authorized(
    await storeCall(c, deps, (s, b) =>
      s.statusQuotes(b, { credential, id: statusId(c), page, now: deps.now(), present: present(c) }),
    ),
  );
  if (result.status !== "ok") {
    return viewedResponse(c, result);
  }
  return pageResponse(c, result.value, page.limit, result.value.candidates);
});

// Prepare-and-record rounds one revoke takes at most: another round only when the quote was accepted again between
// its preparation and its recording (a QuoteRequest answered meanwhile), which a client cannot cause in a loop.
const REVOKE_ROUNDS = 3;

// POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke (QuotesController#revoke). The stamp Delete is LD-signed
// here, once, with the author's key, before the Store records it with the revoke in one transaction, which first
// checks the quote still holds the authorization signed for (statuses.ts revokeQuote).
export const revokeQuote: ApiHandler = async (c, deps) => {
  const credential = userCredential(c, deps);
  const target = { id: statusId(c), quotingId: c.req.param("quoting_status_id") ?? "" };
  for (let round = 0; round < REVOKE_ROUNDS; round++) {
    const prepared = authorized(await storeCall(c, deps, (s, b) => s.prepareRevoke(b, { credential, ...target })));
    if (prepared.status !== "ok") {
      return viewedResponse(c, prepared);
    }
    const { authorization, sign } = prepared.value;
    if (sign !== null && deps.signAsAuthor === undefined) {
      return mastodonError(503, "Revocations cannot be signed here");
    }
    const signed = sign === null ? null : await deps.signAsAuthor!(c.env, sign);
    const result = authorized(
      await storeCall(c, deps, (s, b) =>
        s.revokeQuote(b, {
          credential,
          ...target,
          expected: authorization,
          signed,
          now: deps.now(),
          present: present(c),
        }),
      ),
    );
    if (result.status !== "stale") {
      return viewedResponse(c, result);
    }
  }
  return mastodonError(503, "The quote changed while it was being revoked; try again");
};

export const favouritedBy = interactors("favourited_by");
export const rebloggedBy = interactors("reblogged_by");

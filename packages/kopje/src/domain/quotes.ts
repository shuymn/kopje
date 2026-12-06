import {
  ACCOUNTS_ID_INDEX,
  LOCAL_ACCOUNTS_ID_INDEX,
  QUOTES_STATUS_INDEX,
  STATUSES_ID_INDEX,
  STATUSES_URI_INDEX,
} from "../db/indexes";
import type { Db } from "../db/sql";
import { errorFields } from "../platform/error-message";
import { sameOrigin } from "../platform/http-url";
import { ACTIVITY_ID_LIMIT, withinIdentityBound } from "../platform/identity-bounds";
import { iso } from "../platform/iso-time";
import {
  type QuoteRequestRef,
  quoteAnswerActivity,
  quoteRequestUri,
  recordOutbound,
  stampUri,
  statusFacts,
  statusReach,
  updateActivity,
} from "./activities";
import {
  audienceSql,
  availableLocalSql,
  DISTRIBUTABLE_SQL,
  isDistributable,
  mayQuoteSql,
  MENTION_STATUS_COLUMNS,
  mentionStatusSql,
  type Visibility,
} from "./audience";
import { localFollower } from "./follower-signer";
import { NEW_GENERATION } from "./ids";
import { isolated, JOB_BOOKKEEPING_ROWS, nextJob, QUOTE_REVOCATIONS, runJobItem } from "./job-attempts";
import { notify } from "./notifications";
import { readOperation, writeOperation } from "./operation";
import {
  type ActorState,
  actorState,
  NO_ACTOR_STATE,
  applyRefresh,
  type DocumentRevision,
  isDeletedActor,
  remoteAccount,
  type RemoteActorInput,
  type RemoteRow,
  RetryLater,
  staleAccount,
  SWEEP_BATCH,
  upsertRemoteActor,
} from "./remote-actors";
import {
  followersUri,
  type RemoteQuoteInput,
  type RemoteStatusInput,
  statusByUri,
  visibilityOf,
} from "./remote-status-reads";
import type { storeRemoteStatus } from "./remote-statuses";
import { isDeleted, RETRACTION_TTL_MS } from "./retractions";
import { RowBudget } from "./row-budget";
import { journalHead, quietJournaledEdit } from "./stream-journal";
import { notifyEdited } from "./update-fan-out";

// Taken as a parameter rather than imported: remote-statuses.ts builds on this module.
export type StoreRemoteStatus = typeof storeRemoteStatus;

// Quote posts received from remote servers (Mastodon 4.5's Quote, ActivityPub::VerifyQuoteService, FEP-044f) and
// quotes of local statuses (VIS-28). Clients read them only through audience.ts quoteReads (R35). Verification runs
// in the Worker's job rounds (federation/quotes.ts), which lease what they claim; the work's generation, its lease and
// the recheck flag are the only concurrency to reason about.

export const QUOTE_HOPS = 2;
export const QUOTE_ROUND = 10;
// Mastodon retries five times.
export const QUOTE_BACKOFF_MS = [1, 5, 30, 120, 720].map((minutes) => minutes * 60 * 1000);
// RES-6. quotes.author_fetches' CHECK holds the same bound.
export const QUOTE_AUTHOR_FETCHES = 1 + QUOTE_BACKOFF_MS.length;
export const QUOTE_STAGES = 5;
// Longer than a live round can run: QUOTE_ROUND × QUOTE_STAGES × REQUEST_DEADLINE_MS (15 s) is 12.5 minutes of
// fetching at worst; twice that covers the Store RPCs and JSON-LD processing.
export const QUOTE_LEASE_MS = 25 * 60 * 1000;
export const MAX_LINKED_QUOTES = 100;

// Home's exclude_quotes, as Mastodon 5.0 tests for a Quote.
export function makesQuoteSql(status: string): string {
  return `EXISTS (SELECT 1 FROM main.quotes hq INDEXED BY ${QUOTES_STATUS_INDEX} WHERE hq.status_id = ${status}.id)`;
}

export type QuoteState = "pending" | "accepted" | "rejected" | "revoked" | "deleted";

const LEASED = "(lease_until IS NOT NULL AND verify_after IS lease_until AND lease_until > ?3)";

// broadcast: only a same-version Update's, as Mastodon verifies it inline and broadcasts the state it moved
// (process_status_update_service.rb:82 in v4.7.5).
export type QuoteArrival = { hops: number; fetchAs: string | null; broadcast: boolean; version?: "same" | "newer" };

export function quoteArrival(db: Db, authorId: string, deliveredTo: string | null, hops = QUOTE_HOPS): QuoteArrival {
  return { hops, fetchAs: deliveredTo ?? localFollower(db, authorId)?.follower ?? null, broadcast: false };
}

// Mastodon's worker broadcasts the verification's move unless an Update verifies first (:64, :82).
function startedFlag(arrival: QuoteArrival): 0 | 1 {
  return arrival.broadcast ? 1 : 0;
}

function liveFlag(arrival: QuoteArrival): 0 | 1 | null {
  return arrival.version === undefined ? null : arrival.version === "same" ? 1 : 0;
}

function originOf(uri: string | null): string | null {
  if (uri === null) {
    return null;
  }
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

type QuoteRow = {
  status_id: string;
  status_uri: string;
  account_id: string;
  author_uri: string;
  quoted_uri: string | null;
  quoted_status_id: string | null;
  state: QuoteState;
  approval_uri: string | null;
  attempts: number;
  author_fetches: number;
  hops: number;
  fetch_as: string | null;
  need_author: string | null;
  generation: number;
  recheck: number;
  broadcast: number;
};

function quoteRow(db: Db, statusId: string): QuoteRow | undefined {
  return db.first<QuoteRow>(
    `SELECT q.status_id, s.uri AS status_uri, s.account_id, a.uri AS author_uri, q.quoted_uri, q.quoted_status_id,
			q.state, q.approval_uri, q.attempts, q.author_fetches, q.hops, q.fetch_as, q.need_author, q.generation,
			q.recheck, q.broadcast
		FROM quotes q INDEXED BY ${QUOTES_STATUS_INDEX}
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE q.status_id = ?`,
    statusId,
  );
}

// Mastodon's ActivityPub::Activity::Create#process_quote and ProcessStatusUpdateService#update_quote!. A stamp of this
// instance's origin is dropped (StatusParser#quote_approval_uri). An embedded quoted Note (safe_prefetched_embed) is
// stored only when it is the status's author's own. Answers whether it reset an accepted quote (:346, :368 in v4.7.5).
export function recordQuote(
  db: Db,
  status: { id: string; uri: string; author: { id: string; uri: string } },
  quote: RemoteQuoteInput | null | undefined,
  arrival: QuoteArrival,
  ctx: { now: number; origin: string },
  store: StoreRemoteStatus,
): boolean {
  const named = quote === undefined || quote === null || (!quote.tombstone && quote.uri === status.uri) ? null : quote;
  const existing = db.first<{
    quoted_uri: string | null;
    quoted_account_id: string | null;
    approval_uri: string | null;
    state: QuoteState;
  }>("SELECT quoted_uri, quoted_account_id, approval_uri, state FROM quotes WHERE status_id = ?", status.id);
  if (named === null) {
    if (existing !== undefined) {
      db.run("DELETE FROM quotes WHERE status_id = ?", status.id);
    }
    return false;
  }
  const embedded = named.tombstone ? null : (named.embedded ?? null);
  if (
    embedded !== null &&
    arrival.hops > 0 &&
    embedded.uri === named.uri &&
    embedded.attributedTo === status.author.uri &&
    sameOrigin(embedded.uri, status.author.uri) &&
    db.first("SELECT 1 AS x FROM statuses WHERE uri = ?", embedded.uri) === undefined
  ) {
    store(db, status.author, embedded, {
      now: ctx.now,
      origin: ctx.origin,
      deliveredTo: null,
      fetched: true,
      quoteHops: arrival.hops - 1,
    });
  }
  const approval =
    named.tombstone || named.approvalUri === null || originOf(named.approvalUri) === ctx.origin
      ? null
      : named.approvalUri;
  const legacy = named.legacy ? 1 : 0;
  const localTarget = originOf(named.uri) === ctx.origin;
  // Kept where Mastodon never resets it (process_status_update_service.rb:288-336, :346, :368 in v4.7.5): the same
  // stamp; a local target (VIS-28, C20 of test/quote-model.ts); an accepted self-quote (FEP-044f;
  // docs/mastodon-deviations.md, "Quote verification"); a deleted quote of a gone local status (R35).
  if (
    existing !== undefined &&
    existing.quoted_uri === named.uri &&
    (((existing.state === "deleted") === named.tombstone &&
      (existing.approval_uri === approval ||
        localTarget ||
        (existing.state === "accepted" && existing.quoted_account_id === status.author.id))) ||
      (existing.state === "deleted" &&
        !named.tombstone &&
        localTarget &&
        db.first("SELECT 1 AS x FROM statuses WHERE uri = ? AND withdrawn = 0", named.uri) === undefined))
  ) {
    promoteQuote(db, status.id, arrival, ctx.now);
    reverifyQuote(db, status.id, arrival, ctx.now);
    return false;
  }
  // VIS-28
  const work = !named.tombstone && arrival.hops > 0 && !localTarget;
  // Mastodon's reset is a state-moving save it broadcasts at once (:346, :368).
  const reset = existing?.state === "accepted";
  db.run(
    `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, legacy, approval_uri,
			verify_after, attempts, hops, fetch_as, generation, updated_at, broadcast)
		SELECT ?1, ?2, t.id, t.account_id, CASE WHEN ?3 THEN 'deleted' ELSE 'pending' END, ?4, ?5, ?6, 0, ?7, ?8,
			${NEW_GENERATION}, ?9, ?10
		FROM (SELECT NULL) LEFT JOIN statuses t INDEXED BY ${STATUSES_URI_INDEX}
			ON NOT ?3 AND t.uri = ?2 AND t.reblog_of_id IS NULL
			AND t.withdrawn = 0 AND t.id <> ?1
		WHERE true
		ON CONFLICT (status_id) DO UPDATE SET quoted_uri = excluded.quoted_uri, quoted_status_id = excluded.quoted_status_id,
			quoted_account_id = excluded.quoted_account_id, state = excluded.state, legacy = excluded.legacy, approval_uri = excluded.approval_uri,
			verify_after = excluded.verify_after, attempts = 0, author_fetches = 0, hops = excluded.hops,
			fetch_as = excluded.fetch_as, need_author = NULL, generation = excluded.generation, recheck = 0,
			lease_until = NULL, authorization_id = NULL, activity_uri = NULL, updated_at = excluded.updated_at,
			broadcast = excluded.broadcast`,
    status.id,
    named.uri,
    named.tombstone ? 1 : 0,
    legacy,
    approval,
    work ? ctx.now : null,
    named.tombstone ? 0 : Math.max(0, Math.min(arrival.hops, QUOTE_HOPS)),
    named.tombstone ? null : arrival.fetchAs,
    iso(ctx.now),
    work && !reset ? startedFlag(arrival) : 0,
  );
  return reset;
}

// ProcessStatusUpdateService#handle_implicit_update! and fetch_and_verify_quote! (:82, :348 in v4.7.5).
export function refreshQuote(
  db: Db,
  status: { id: string; uri: string; author: { id: string; uri: string } },
  quote: RemoteQuoteInput | null | undefined,
  arrival: QuoteArrival,
  ctx: { now: number; origin: string },
  store: StoreRemoteStatus,
): boolean {
  const stored = db.first<{ quoted_uri: string | null }>(
    "SELECT quoted_uri FROM quotes WHERE status_id = ?",
    status.id,
  );
  if (stored !== undefined && quote?.tombstone === false && quote.uri === stored.quoted_uri) {
    return recordQuote(db, status, quote, arrival, ctx, store);
  }
  promoteQuote(db, status.id, arrival, ctx.now);
  return false;
}

// A live work keeps its generation, due time, attempts and author fetches, so arrivals that keep coming cannot hold
// a quote undecided (test/quote-authoring.test.ts concurrency row 17).
export function promoteQuote(db: Db, statusId: string, arrival: QuoteArrival, now: number): void {
  if (arrival.hops < QUOTE_HOPS) {
    return;
  }
  db.run(
    `UPDATE quotes SET hops = ?2, fetch_as = COALESCE(?4, fetch_as),
			attempts = CASE WHEN verify_after IS NULL THEN 0 ELSE attempts END,
			author_fetches = CASE WHEN verify_after IS NULL THEN 0 ELSE author_fetches END,
			updated_at = CASE WHEN verify_after IS NULL THEN ?5 ELSE updated_at END,
			generation = CASE WHEN verify_after IS NULL THEN ${NEW_GENERATION} ELSE generation END,
			broadcast = CASE WHEN verify_after IS NULL THEN ?6 WHEN broadcast = 2 THEN coalesce(?7, 2) ELSE broadcast END,
			verify_after = COALESCE(verify_after, ?3)
		WHERE status_id = ?1 AND state = 'pending' AND quoted_uri IS NOT NULL AND local = 0
			AND NOT EXISTS (SELECT 1 FROM local_accounts l WHERE l.account_id = quotes.quoted_account_id)`,
    statusId,
    QUOTE_HOPS,
    now,
    arrival.fetchAs,
    iso(now),
    startedFlag(arrival),
    liveFlag(arrival),
  );
}

function renewAccepted(db: Db, statusId: string, broadcast: 0 | 1, now: number): void {
  db.run(
    `UPDATE quotes SET verify_after = ?2, attempts = 0, author_fetches = 0, hops = max(hops, 1), updated_at = ?3,
			generation = ${NEW_GENERATION}, broadcast = ?4
		WHERE status_id = ?1`,
    statusId,
    now,
    iso(now),
    broadcast,
  );
}

// ProcessStatusUpdateService#fetch_and_verify_quote! (:60, :348 in v4.7.5). A Mastodon server answers 404 for a
// stamp once it rejected or revoked it (quote_authorizations_controller.rb:23-28), so those are not verified again.
function reverifyQuote(db: Db, statusId: string, arrival: QuoteArrival, now: number): void {
  if (arrival.hops < QUOTE_HOPS || arrival.version === undefined) {
    return;
  }
  const work = db.first<{ verify_after: number | null; broadcast: number }>(
    `SELECT verify_after, broadcast FROM quotes
		WHERE status_id = ?1 AND state = 'accepted' AND quoted_uri IS NOT NULL AND local = 0
			AND NOT EXISTS (SELECT 1 FROM local_accounts l WHERE l.account_id = quotes.quoted_account_id)`,
    statusId,
  );
  if (work === undefined) {
    return;
  }
  if (work.verify_after === null) {
    renewAccepted(db, statusId, startedFlag(arrival), now);
  } else if (work.broadcast === 2) {
    db.run("UPDATE quotes SET broadcast = ?2 WHERE status_id = ?1", statusId, liveFlag(arrival));
  }
}

export function linkQuotes(db: Db, status: { id: string; uri: string }, now: number): void {
  db.run(
    `UPDATE quotes INDEXED BY ${QUOTES_STATUS_INDEX}
		SET quoted_status_id = ?1, quoted_account_id = (SELECT account_id FROM statuses WHERE id = ?1),
			need_author = NULL, generation = ${NEW_GENERATION}, verify_after = CASE WHEN hops > 0 THEN ?3 ELSE verify_after END,
			attempts = CASE WHEN hops > 0 THEN 0 ELSE attempts END, updated_at = ?4
		WHERE status_id IN (SELECT status_id FROM quotes INDEXED BY quotes_unresolved
			WHERE quoted_uri = ?2 AND quoted_status_id IS NULL AND state = 'pending' AND status_id <> ?1 AND NOT ${LEASED}
			LIMIT ?5)`,
    status.id,
    status.uri,
    now,
    iso(now),
    MAX_LINKED_QUOTES,
  );
}

export function quoteDue(db: Db, statusId: string, now: number): boolean {
  return db.first("SELECT 1 AS x FROM quotes WHERE status_id = ? AND verify_after <= ?", statusId, now) !== undefined;
}

export function quotesDue(db: Db, now: number): boolean {
  return db.first("SELECT 1 AS x FROM quotes WHERE verify_after <= ? ORDER BY verify_after LIMIT 1", now) !== undefined;
}

// Mastodon's DistributionWorker with `update: true` after a quote's state change, in a savepoint of its own: the
// state change, a VIS-28 boundary, stays committed (docs/engineering.md, "Ordering, rounds and fences").
export function fanOutQuoteChange(db: Db, statusId: string, now: number): void {
  const author = db.first<{ account_id: string }>(
    `SELECT account_id FROM statuses INDEXED BY ${STATUSES_ID_INDEX} WHERE id = ?`,
    statusId,
  );
  if (author === undefined) {
    return;
  }
  const ran = isolated(db, () => notifyEdited(db, statusId, author.account_id, now));
  if (!ran.ok) {
    console.error({ event: "kopje.quote.fan_out.failed", ...errorFields(ran.error) });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Verification: what the Worker needs to fetch (quoteWork), and what it fetched (completeQuote)
// ---------------------------------------------------------------------------------------------------------------

export type Fetched<T> = { kind: "ok"; value: T } | { kind: "gone" } | { kind: "unusable" } | { kind: "transient" };

// Ids only: an inlined object is never trusted beyond its id.
export type StampInput = {
  context: boolean;
  types: string[];
  id: string | null;
  attributedTo: string | null;
  interactingObject: string | null;
  interactionTarget: string | null;
};

export type QuoteStage = "quoted" | "author" | "stamp" | "decide";

export type QuoteWork = {
  statusId: string;
  quotedUri: string;
  approvalUri: string | null;
  stage: QuoteStage;
  fetch: string | null;
  signer: string | null;
  generation: number;
  authorState: ActorState;
};

type Linked = {
  id: string;
  uri: string;
  account_id: string;
  author_uri: string;
  visibility: Visibility;
  local: number;
};

// RES-7
function targetOf(db: Db, row: QuoteRow): (Linked & { withdrawn: number }) | undefined {
  const columns =
    "t.id, t.uri, t.account_id, a.uri AS author_uri, t.visibility, a.domain IS NULL AS local, t.withdrawn";
  return row.quoted_status_id !== null
    ? db.first<Linked & { withdrawn: number }>(
        `SELECT ${columns} FROM statuses t INDEXED BY ${STATUSES_ID_INDEX}
					CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = t.account_id
				WHERE t.id = ?`,
        row.quoted_status_id,
      )
    : db.first<Linked & { withdrawn: number }>(
        `SELECT ${columns} FROM statuses t INDEXED BY ${STATUSES_URI_INDEX}
					CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = t.account_id
				WHERE t.uri = ? AND t.reblog_of_id IS NULL AND t.id <> ?`,
        row.quoted_uri,
        row.status_id,
      );
}

function quotedOf(db: Db, row: QuoteRow): Linked | undefined {
  const target = targetOf(db, row);
  return target === undefined || target.withdrawn === 1 ? undefined : target;
}

function revoked(db: Db, approvalUri: string, authorUri: string): boolean {
  return (
    db.first(
      "SELECT 1 AS x FROM quote_revocations WHERE authorization = ? AND actor_uri = ?",
      approvalUri,
      authorUri,
    ) !== undefined
  );
}

function stampStage(db: Db, row: QuoteRow, quoted: Linked): boolean {
  return (
    quoted.account_id !== row.account_id &&
    quoted.local !== 1 &&
    isDistributable(quoted.visibility) &&
    row.approval_uri !== null &&
    !revoked(db, row.approval_uri, quoted.author_uri)
  );
}

// Mastodon's account_from_uri
function authorDue(db: Db, uri: string, now: number): boolean {
  const account = db.first<{ id: string }>("SELECT id FROM accounts WHERE uri = ?", uri);
  return account === undefined || staleAccount(db, account.id, now);
}

// Derived from the row and the Store, so it can move without the row changing: an outcome is checked against it too.
function stageOf(
  db: Db,
  row: QuoteRow,
  now: number,
  quoted = quotedOf(db, row),
): { stage: QuoteStage; fetch: string | null } {
  if (quoted !== undefined) {
    return stampStage(db, row, quoted) ? { stage: "stamp", fetch: row.approval_uri } : { stage: "decide", fetch: null };
  }
  if (row.need_author !== null && authorDue(db, row.need_author, now)) {
    return { stage: "author", fetch: row.author_fetches < QUOTE_AUTHOR_FETCHES ? row.need_author : null };
  }
  return { stage: "quoted", fetch: row.quoted_uri };
}

function current(
  db: Db,
  row: QuoteRow,
  expected: { generation: number; stage: QuoteStage; fetch: string | null; now: number },
  quoted = quotedOf(db, row),
) {
  if (row.generation !== expected.generation) {
    return false;
  }
  const at = stageOf(db, row, expected.now, quoted);
  return at.stage === expected.stage && at.fetch === expected.fetch;
}

function moved(db: Db, row: QuoteRow, now: number): QuoteVerified {
  db.run(
    `UPDATE quotes SET verify_after = ?2, generation = ${NEW_GENERATION} WHERE status_id = ?1`,
    row.status_id,
    now,
  );
  return { done: false, due: true, state: row.state, next: true };
}

function signerOf(db: Db, row: QuoteRow): string | null {
  if (row.fetch_as === null) {
    return null;
  }
  return (
    db.first<{ username: string }>(
      `SELECT a.username FROM local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX}
				CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = l.account_id
				WHERE l.account_id = ?1 AND ${availableLocalSql("l")}
					AND (EXISTS (SELECT 1 FROM status_mentions m WHERE m.status_id = ?2 AND m.account_id = ?1)
						OR EXISTS (SELECT 1 FROM follows f WHERE f.account_id = ?1 AND f.target_account_id = ?3 AND f.state = 'accepted'))`,
      row.fetch_as,
      row.status_id,
      row.account_id,
    )?.username ?? null
  );
}

export const quoteWork = readOperation<{ statusId: string; now: number }, QuoteWork | null>((db, { statusId, now }) => {
  const row = quoteRow(db, statusId);
  if (row === undefined || row.quoted_uri === null || (row.state !== "pending" && row.state !== "accepted")) {
    return null;
  }
  const { stage, fetch } = stageOf(db, row, now);
  return {
    statusId: row.status_id,
    quotedUri: row.quoted_uri,
    approvalUri: row.approval_uri,
    stage,
    fetch,
    signer: signerOf(db, row),
    generation: row.generation,
    authorState: stage === "author" && fetch !== null ? actorState(db, fetch) : NO_ACTOR_STATE,
  };
});

export type QuoteVerification = {
  statusId: string;
  now: number;
  origin: string;
  quotedUri: string;
  approvalUri: string | null;
  generation: number;
  stage: QuoteStage;
  fetch: string | null;
  signer: string | null;
  quoted?: Fetched<RemoteStatusInput>;
  author?: Fetched<RemoteActorInput>;
  authorRevision?: DocumentRevision;
  stamp?: Fetched<StampInput>;
};

export type QuoteVerified = {
  done: boolean;
  due: boolean;
  state: QuoteState | null;
  next: boolean;
  syncWaiting?: boolean;
};

// The decision runs the update fan-out when its flag is 1 or 2, as Mastodon broadcasts the first verification and
// the worker's after a failure that may pass (:82, refetch_and_verify_quote_worker.rb:10-13 in v4.7.5).
function finish(
  db: Db,
  row: QuoteRow,
  state: QuoteState,
  work: "done" | "retry",
  now: number,
  keep: string | null = null,
  resigned = false,
): QuoteVerified {
  const attempts = work === "retry" ? row.attempts + 1 : row.attempts;
  const delay = work === "retry" ? QUOTE_BACKOFF_MS[attempts - 1] : undefined;
  const again = row.recheck === 1 && work === "done" && state === "accepted";
  const verifyAfter = again ? now : delay === undefined ? null : now + delay;
  const fetched = work === "done" || (work === "retry" && delay === undefined) ? null : keep;
  const flag = row.recheck === 1 ? 1 : row.broadcast;
  db.run(
    `UPDATE quotes SET state = ?2, verify_after = ?3, attempts = ?4, need_author = ?5, updated_at = ?6,
			generation = ${NEW_GENERATION}, recheck = 0, lease_until = NULL, broadcast = ?7
		WHERE status_id = ?1`,
    row.status_id,
    state,
    verifyAfter,
    attempts,
    fetched,
    iso(now),
    verifyAfter === null ? 0 : work === "retry" && !resigned ? 2 : flag,
  );
  if (work === "done" && state !== row.state && (again ? row.broadcast : flag) !== 0) {
    fanOutQuoteChange(db, row.status_id, now);
  }
  return { done: !again, due: quotesDue(db, now), state, next: false };
}

// A server may refuse one signer only, as Mastodon answers 404 to a viewer it refuses: a gone or unusable answer under
// a signer the row no longer names is retried.
function failed(
  db: Db,
  row: QuoteRow,
  keep: QuoteState,
  fetched: Fetched<unknown>,
  input: QuoteVerification,
  held: string | null,
  ends: QuoteState = keep,
) {
  const final = fetched.kind !== "transient";
  return final && input.signer === signerOf(db, row)
    ? finish(db, row, ends, "done", input.now)
    : finish(db, row, keep, "retry", input.now, held, final);
}

// VerifyQuoteService#accept_quote! and FEP-044f "Verifying a quote"; ID-2.
function stampValid(stamp: StampInput, row: QuoteRow, quoted: Linked): boolean {
  return (
    stamp.context &&
    stamp.types.includes("QuoteAuthorization") &&
    stamp.id !== null &&
    stamp.id === row.approval_uri &&
    stamp.attributedTo !== null &&
    sameOrigin(stamp.id, stamp.attributedTo) &&
    stamp.attributedTo === quoted.author_uri &&
    stamp.interactingObject === row.status_uri &&
    stamp.interactionTarget === quoted.uri
  );
}

function refreshQuoted(
  db: Db,
  row: QuoteRow,
  input: QuoteVerification,
  keep: QuoteState,
  stored: RemoteRow,
): QuoteVerified {
  const { now, origin } = input;
  const fetched = input.author!;
  if (isDeletedActor(db, stored.uri, now)) {
    return finish(db, row, keep, "done", now);
  }
  const document = fetched.kind === "ok" ? fetched.value : fetched.kind === "gone" ? "gone" : null;
  const refreshed = applyRefresh(db, stored, document, origin, now, input.authorRevision ?? null);
  if (refreshed.kind === "current") {
    return moved(db, row, now);
  }
  if (refreshed.kind === "refused" || refreshed.frozen) {
    return finish(db, row, keep, "done", now);
  }
  return authorFetched(db, row, keep, refreshed.syncWaiting);
}

function authorFetched(db: Db, row: QuoteRow, keep: QuoteState, syncWaiting: boolean): QuoteVerified {
  db.run(
    `UPDATE quotes SET generation = ${NEW_GENERATION}, author_fetches = author_fetches + 1 WHERE status_id = ?`,
    row.status_id,
  );
  return { done: false, due: true, state: keep, next: true, syncWaiting };
}

function storeQuoted(
  db: Db,
  row: QuoteRow,
  input: QuoteVerification,
  keep: QuoteState,
  store: StoreRemoteStatus,
): Linked | QuoteVerified {
  const { now, origin } = input;
  if (input.stage === "author" && row.author_fetches >= QUOTE_AUTHOR_FETCHES) {
    return finish(db, row, keep, "done", now);
  }
  const stored = row.need_author === null ? undefined : remoteAccount(db, row.need_author);
  if (input.author !== undefined && stored !== undefined) {
    return refreshQuoted(db, row, input, keep, stored);
  }
  if (input.author !== undefined) {
    const document = input.author;
    if (document.kind !== "ok") {
      return failed(db, row, keep, document, input, row.need_author);
    }
    if (document.value.uri !== row.need_author || isDeletedActor(db, document.value.uri, now)) {
      return finish(db, row, keep, "done", now);
    }
    // R38
    const stored = upsertRemoteActor(db, document.value, origin, now);
    if (stored === undefined || stored.frozen) {
      return finish(db, row, keep, "done", now);
    }
    return authorFetched(db, row, keep, stored.syncWaiting);
  }
  const fetched = input.quoted;
  if (fetched === undefined) {
    return finish(db, row, keep, "retry", now, row.need_author);
  }
  if (fetched.kind !== "ok") {
    return failed(db, row, keep, fetched, input, row.need_author);
  }
  const status = fetched.value;
  const authorUri = status.attributedTo;
  if (
    status.uri !== row.quoted_uri ||
    authorUri === null ||
    authorUri.length > 2048 ||
    !sameOrigin(authorUri, status.uri) ||
    originOf(authorUri) === origin ||
    isDeletedActor(db, authorUri, now)
  ) {
    return finish(db, row, keep, "done", now);
  }
  const author = remoteAccount(db, authorUri);
  if (author === undefined || (row.need_author !== authorUri && staleAccount(db, author.id, now))) {
    if (row.need_author === authorUri) {
      return finish(db, row, keep, "done", now);
    }
    if (row.need_author !== null) {
      return finish(db, row, keep, "retry", now, authorUri);
    }
    db.run(
      `UPDATE quotes SET need_author = ?2, generation = ${NEW_GENERATION}, updated_at = ?3 WHERE status_id = ?1`,
      row.status_id,
      authorUri,
      iso(now),
    );
    return { done: false, due: true, state: keep, next: true };
  }
  if (authorUri !== row.author_uri && !isDistributable(visibilityOf(status, followersUri(db, author.id)))) {
    return finish(db, row, keep, "done", now);
  }
  store(db, author, status, {
    now,
    origin,
    deliveredTo: null,
    fetched: true,
    quoteHops: Math.max(0, row.hops - 1),
  });
  return quotedOf(db, { ...row, quoted_status_id: null }) ?? finish(db, row, keep, "done", now);
}

// Mastodon's VerifyQuoteService
export function verifyQuote(db: Db, input: QuoteVerification, store: StoreRemoteStatus): QuoteVerified {
  const { now } = input;
  const row = quoteRow(db, input.statusId);
  if (
    row === undefined ||
    (row.state !== "pending" && row.state !== "accepted") ||
    row.generation !== input.generation ||
    row.quoted_uri !== input.quotedUri ||
    row.approval_uri !== input.approvalUri
  ) {
    return { done: true, due: quotesDue(db, now), state: row?.state ?? null, next: false };
  }
  const target = targetOf(db, row);
  if (target?.withdrawn === 1) {
    return finish(db, row, row.state, "done", now);
  }
  if (!current(db, row, input, target)) {
    return moved(db, row, now);
  }
  const keep = row.state;
  const lost = (gone: boolean): QuoteState => (keep === "accepted" ? "revoked" : gone ? "rejected" : "pending");
  const found = target ?? storeQuoted(db, row, input, keep, store);
  if ("done" in found) {
    return found;
  }
  const quoted = found;
  if (row.quoted_status_id !== quoted.id) {
    db.run(
      `UPDATE quotes SET quoted_status_id = ?2, quoted_account_id = ?3, need_author = NULL, generation = ${NEW_GENERATION}
			WHERE status_id = ?1`,
      row.status_id,
      quoted.id,
      quoted.account_id,
    );
  }
  // VerifyQuoteService
  if (quoted.account_id === row.account_id) {
    return finish(db, row, "accepted", "done", now);
  }
  if (!isDistributable(quoted.visibility) || quoted.local === 1 || row.approval_uri === null) {
    return finish(db, row, keep, "done", now);
  }
  // Only the quoted author's counts: anyone may Delete the same URI.
  if (revoked(db, row.approval_uri, quoted.author_uri) || isDeleted(db, quoted.author_uri, row.approval_uri, now)) {
    return finish(db, row, lost(false), "done", now);
  }
  const stamp = input.stamp;
  if (stamp === undefined) {
    return { done: false, due: true, state: keep, next: true };
  }
  // QuoteAuthorizationsController answers 404 to a viewer StatusPolicy refuses, a public status's included.
  if (stamp.kind !== "ok") {
    return failed(db, row, keep, stamp, input, null, stamp.kind === "gone" ? lost(true) : keep);
  }
  return finish(db, row, stampValid(stamp.value, row, quoted) ? "accepted" : lost(false), "done", now);
}

export const chargeQuote = writeOperation<
  { statusId: string; generation: number; stage: QuoteStage; fetch: string | null; now: number },
  void
>((db, input) => {
  const row = quoteRow(db, input.statusId);
  if (
    row === undefined ||
    row.generation !== input.generation ||
    (row.state !== "pending" && row.state !== "accepted")
  ) {
    return;
  }
  if (current(db, row, input)) {
    finish(db, row, row.state, "retry", input.now, row.need_author);
  } else {
    moved(db, row, input.now);
  }
});

export const claimQuotes = writeOperation<
  { now: number; limit: number },
  { ids: string[]; generations: number[]; more: boolean }
>((db, { now, limit }) => {
  const ids = db
    .all<{ status_id: string }>(
      "SELECT status_id FROM quotes WHERE verify_after <= ? ORDER BY verify_after LIMIT ?",
      now,
      limit,
    )
    .map((row) => row.status_id);
  if (ids.length === 0) {
    return { ids, generations: [], more: false };
  }
  const claimed = new Map(
    db
      .all<{ status_id: string; generation: number }>(
        `UPDATE quotes SET verify_after = ?1, lease_until = ?1, generation = ${NEW_GENERATION}
				WHERE status_id IN (SELECT value FROM json_each(?2)) RETURNING status_id, generation`,
        now + QUOTE_LEASE_MS,
        JSON.stringify(ids),
      )
      .map((row) => [row.status_id, row.generation]),
  );
  return { ids, generations: ids.map((id) => claimed.get(id)!), more: quotesDue(db, now) };
});

// ---------------------------------------------------------------------------------------------------------------
// Revocation: the Delete of a stamp
// ---------------------------------------------------------------------------------------------------------------

// RES-6
export const REVOCATION_BATCHES = 100;

type Revocation = { authorization: string; actor_uri: string; attempts: number };

function nextRevocation(db: Db, now: number): Revocation | undefined {
  return nextJob<Revocation>(db, QUOTE_REVOCATIONS, now);
}

// RES-5
function revocationItem(db: Db, revocation: Revocation, left: () => number, now: number): boolean {
  const ran = runJobItem(
    db,
    QUOTE_REVOCATIONS,
    [revocation.authorization, revocation.actor_uri],
    revocation.attempts,
    now,
    () => {
      const item = new RowBudget(db, left() - JOB_BOOKKEEPING_ROWS);
      return revocationBatch(db, revocation.authorization, revocation.actor_uri, () => item.left(), now);
    },
  );
  return ran.ok && ran.value;
}

// Mastodon's Delete#revoke_quote, Quote#reject!
function revocationBatch(db: Db, approvalUri: string, actorUri: string, left: () => number, now: number) {
  const actorId = db.first<{ id: string }>("SELECT id FROM accounts WHERE uri = ?", actorUri)?.id;
  const room = Math.floor(left() / 3);
  if (actorId !== undefined && room > 0) {
    db.run(
      `UPDATE quotes SET state = CASE state WHEN 'accepted' THEN 'revoked' ELSE 'rejected' END, verify_after = NULL,
				updated_at = ?3, generation = ${NEW_GENERATION}
			WHERE status_id IN (SELECT status_id FROM quotes
				WHERE approval_uri = ?1 AND quoted_account_id = ?2 AND state IN ('pending', 'accepted') LIMIT ?4)`,
      approvalUri,
      actorId,
      iso(now),
      room,
    );
  }
  const remaining =
    actorId !== undefined &&
    db.first(
      `SELECT 1 AS x FROM quotes
			WHERE approval_uri = ?1 AND quoted_account_id = ?2 AND state IN ('pending', 'accepted') LIMIT 1`,
      approvalUri,
      actorId,
    ) !== undefined;
  if (!remaining && left() > 0) {
    db.run(
      "UPDATE quote_revocations SET pending = 0 WHERE authorization = ? AND actor_uri = ? AND pending = 1",
      approvalUri,
      actorUri,
    );
    return false;
  }
  return true;
}

// Another actor's Delete of the same URI revokes nothing. The received accepted quote the stamp approved is fanned
// out, as Delete#revoke_quote finds one quote and broadcasts it (delete.rb:57-66 in v4.7.5).
export function revokeStamp(
  db: Db,
  actor: { id: string; uri: string },
  approvalUri: string,
  left: () => number,
  now: number,
  forward: Record<string, unknown> | null = null,
): boolean | null {
  const local = revokeLocalStamp(db, actor, approvalUri, forward, now);
  const named =
    local ||
    db.first(
      "SELECT 1 AS x FROM quotes WHERE approval_uri = ? AND quoted_account_id = ? LIMIT 1",
      approvalUri,
      actor.id,
    ) !== undefined;
  if (!named) {
    return null;
  }
  const holder = stampHolder(db, actor, approvalUri, now);
  if (
    holder !== undefined &&
    db.run(
      `UPDATE quotes SET state = 'revoked', verify_after = NULL, updated_at = ?2, generation = ${NEW_GENERATION}
			WHERE status_id = ?1 AND state = 'accepted'`,
      holder.status_id,
      iso(now),
    ) > 0
  ) {
    fanOutQuoteChange(db, holder.status_id, now);
  }
  const recorded = db.run(
    `INSERT INTO quote_revocations (authorization, actor_uri, revoked_at, pending) VALUES (?, ?, ?, 1)
		ON CONFLICT DO NOTHING`,
    approvalUri,
    actor.uri,
    now,
  );
  if (recorded === 0) {
    return nextRevocation(db, now) !== undefined;
  }
  return revocationItem(db, { authorization: approvalUri, actor_uri: actor.uri, attempts: 0 }, left, now);
}

export function continueRevocations(db: Db, left: () => number, now: number): boolean {
  for (let batch = 0; batch < REVOCATION_BATCHES && left() > JOB_BOOKKEEPING_ROWS; batch++) {
    const revocation = nextRevocation(db, now);
    if (revocation === undefined) {
      return false;
    }
    if (revocationItem(db, revocation, left, now)) {
      return true;
    }
  }
  return nextRevocation(db, now) !== undefined;
}

const MAX_RECHECKED = 100;

export const STAMP_HOLDER_CANDIDATES = 16;

// RES-6. Past the cap only quotes accepted without a stamp's verification (the actor's own self-quotes, imported
// rows) can stand ahead of the holder: only the actor that flooded its own stamp loses.
export function stampHolder(
  db: Db,
  actor: { id: string },
  approvalUri: string,
  now: number,
): { status_id: string; verify_after: number | null; leased: number } | undefined {
  return db.first<{ status_id: string; verify_after: number | null; leased: number }>(
    `SELECT c.status_id, c.verify_after, c.leased
		FROM (SELECT status_id, local, verify_after, ${LEASED} AS leased FROM quotes INDEXED BY quotes_approval
				WHERE approval_uri = ?1 AND quoted_account_id = ?2 AND state = 'accepted' LIMIT ?4) c
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.status_id
		WHERE s.account_id <> ?2 AND c.local = 0 LIMIT 1`,
    approvalUri,
    actor.id,
    now,
    STAMP_HOLDER_CANDIDATES,
  );
}

// A relayed Delete without the author's proof revokes nothing on its word; it rechecks the stamp (VIS-28,
// quote-authoring concurrency row 17), standing for Delete#revoke_quote's broadcast.
export function recheckStamp(db: Db, actor: { id: string }, approvalUri: string, now: number): boolean {
  const accepted = stampHolder(db, actor, approvalUri, now);
  if (accepted?.leased === 1) {
    db.run("UPDATE quotes SET recheck = 1 WHERE status_id = ?", accepted.status_id);
  } else if (accepted !== undefined && accepted.verify_after === null) {
    renewAccepted(db, accepted.status_id, 1, now);
  } else if (accepted !== undefined) {
    db.run("UPDATE quotes SET broadcast = 1 WHERE status_id = ?", accepted.status_id);
  }
  const marked = db.run(
    `UPDATE quotes INDEXED BY ${QUOTES_STATUS_INDEX} SET recheck = 1
		WHERE status_id IN (SELECT status_id FROM quotes INDEXED BY quotes_leased
			WHERE approval_uri = ?1 AND state = 'pending' AND ${LEASED} LIMIT ?4)`,
    approvalUri,
    actor.id,
    now,
    MAX_RECHECKED,
  );
  return accepted !== undefined || marked > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// The quotes list (statuses.ts statusQuotes, R35)
// ---------------------------------------------------------------------------------------------------------------

// docs/visibility.md "Read bounds"
export function acceptedQuoteWindow(
  db: Db,
  quotedId: string,
  range: { readonly max: string | null; readonly min: string | null; readonly ascending: boolean },
  limit: number,
  audience?: string | null,
): string[] {
  return db
    .all<{ status_id: string }>(
      `SELECT q.status_id FROM quotes q INDEXED BY quotes_accepted
			${audience === undefined ? "" : `CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id`}
			WHERE q.quoted_status_id = ?1 AND q.state = 'accepted' AND q.status_id < ?2 AND q.status_id > ?3
				${audience === undefined ? "" : `AND ${audienceSql("s", "?5")}`}
			ORDER BY q.status_id ${range.ascending ? "ASC" : "DESC"} LIMIT ?4`,
      quotedId,
      range.max ?? ":",
      range.min ?? "",
      limit,
      ...(audience === undefined ? [] : [audience]),
    )
    .map((row) => row.status_id);
}

// ---------------------------------------------------------------------------------------------------------------
// Being quoted: QuoteRequests for local statuses, Kopje's stamps and their revocation (VIS-28)
// ---------------------------------------------------------------------------------------------------------------

// A request past it is refused with a retry (503), never by evicting a live row.
export const MAX_QUOTE_REQUESTS_PER_ACTOR = 100;

// Never reused: the unique index refuses a repeat, and a retired id stays in quote_revocations for good.
function freshAuthorization(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Quote#ensure_quoted_access
export function ensureQuotedAccess(db: Db, quotingId: string, quotedAuthorId: string): void {
  db.run(
    `INSERT INTO status_mentions (status_id, account_id, silent, ${MENTION_STATUS_COLUMNS})
		VALUES (?1, ?2, 1, ${mentionStatusSql("?1")}) ON CONFLICT DO NOTHING`,
    quotingId,
    quotedAuthorId,
  );
}

export type QuoteRequestInput = {
  id: string;
  object: string;
  instrument: string;
  embedded: RemoteStatusInput | null;
};

export type QuoteRequestOutcome =
  // Mastodon fetches the instrument on_behalf_of the quoted author.
  | { kind: "need"; uri: string; as: string }
  | { kind: "ignored"; reason: string }
  | { kind: "answered"; reason: string };

type QuotedTarget = {
  id: string;
  uri: string;
  account_id: string;
  author_uri: string;
  username: string;
  allowed: number;
};

// Mastodon's ActivityPub::Activity::QuoteRequest. R36, VIS-28, ID-7 (docs/visibility.md R36). The answer is decided
// and written in this one transaction, the inbox's final Store round; an earlier round returns `need` before any write.
// Mastodon's broadcast skips the notifications (quote_request.rb:41 in v4.7.5).
export function answerQuoteRequest(
  db: Db,
  actor: { id: string; uri: string },
  request: QuoteRequestInput,
  ctx: {
    now: number;
    origin: string;
    deliveredTo: string | null;
    prefetched: RemoteStatusInput | null | undefined;
    storeNow: number;
  },
  store: StoreRemoteStatus,
): QuoteRequestOutcome {
  const { now } = ctx;
  if (db.first("SELECT 1 AS x FROM quote_requests WHERE activity_uri = ?", request.id) !== undefined) {
    return { kind: "ignored", reason: "duplicate" };
  }
  const quoted = db.first<QuotedTarget>(
    `SELECT t.id, t.uri, t.account_id, a.uri AS author_uri, a.username, ${mayQuoteSql("t", "?2")} AS allowed
		FROM statuses t INDEXED BY ${STATUSES_URI_INDEX} CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
			ON a.id = t.account_id
			CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
		WHERE t.uri = ?1 AND t.reblog_of_id IS NULL AND t.withdrawn = 0 AND t.visibility IN ${DISTRIBUTABLE_SQL}
			AND ${availableLocalSql("l")}`,
    request.object,
    actor.id,
  );
  if (quoted === undefined) {
    return { kind: "ignored", reason: "unknown-object" };
  }
  const live =
    db.first<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM quote_requests WHERE actor_uri = ? AND answered_at > ? LIMIT ?)`,
      actor.uri,
      now - RETRACTION_TTL_MS,
      MAX_QUOTE_REQUESTS_PER_ACTOR,
    )?.n ?? 0;
  if (live >= MAX_QUOTE_REQUESTS_PER_ACTOR) {
    throw new RetryLater("quote-request-cap");
  }
  const ref: QuoteRequestRef = {
    id: request.id,
    actorUri: actor.uri,
    actorId: actor.id,
    quotedUri: quoted.uri,
    instrumentUri: request.instrument,
  };
  if (quoted.allowed !== 1) {
    recordAnswer(db, ref, quoted.id, now);
    recordOutbound(db, quoted.account_id, quoteAnswerActivity("Reject", quoted.author_uri, ref), now);
    return { kind: "answered", reason: "quote-rejected" };
  }
  let quotingId = statusByUri(db, request.instrument)?.id;
  if (quotingId === undefined) {
    const embedded = request.embedded;
    const document =
      embedded !== null &&
      embedded.uri === request.instrument &&
      embedded.attributedTo === actor.uri &&
      sameOrigin(embedded.uri, actor.uri)
        ? embedded
        : ctx.prefetched;
    if (document === undefined) {
      return { kind: "need", uri: request.instrument, as: quoted.username };
    }
    if (document === null) {
      return { kind: "ignored", reason: "unfetchable" };
    }
    const stored = store(db, actor, document, {
      now,
      origin: ctx.origin,
      deliveredTo: ctx.deliveredTo,
      fetched: true,
      readReplies: { storeNow: ctx.storeNow },
    });
    quotingId = document.uri === request.instrument ? stored.statusId : undefined;
    if (quotingId === undefined) {
      return { kind: "ignored", reason: stored.reason };
    }
  }
  const row = db.first<{ state: QuoteState; authorization_id: string | null }>(
    `SELECT q.state, q.authorization_id FROM quotes q INDEXED BY ${QUOTES_STATUS_INDEX}
		CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
		WHERE q.status_id = ?1 AND q.quoted_status_id = ?2 AND s.account_id = ?3 AND s.reblog_of_id IS NULL
			AND NOT EXISTS (SELECT 1 FROM inbound_jobs j WHERE j.kind = 'delete' AND j.key = ?1 AND j.done_at IS NULL)`,
    quotingId,
    quoted.id,
    actor.id,
  );
  if (row === undefined) {
    return { kind: "ignored", reason: "not-a-quote" };
  }
  recordAnswer(db, ref, quoted.id, now);
  if (row.state === "accepted" && row.authorization_id !== null) {
    const stamp = stampUri(quoted.author_uri, row.authorization_id);
    recordOutbound(db, quoted.account_id, quoteAnswerActivity("Accept", quoted.author_uri, ref, stamp), now);
    return { kind: "answered", reason: "quote-accepted-again" };
  }
  const authorization = freshAuthorization();
  // Mastodon broadcasts it with skip_notifications (activity/quote_request.rb:41 in v4.7.5).
  const head = journalHead(db);
  db.run(
    `UPDATE quotes SET state = 'accepted', authorization_id = ?3, activity_uri = ?4, verify_after = NULL,
			lease_until = NULL, recheck = 0, need_author = NULL, generation = ${NEW_GENERATION}, updated_at = ?5
		WHERE status_id = ?1 AND quoted_status_id = ?2`,
    quotingId,
    quoted.id,
    authorization,
    request.id,
    iso(now),
  );
  quietJournaledEdit(db, head, quotingId);
  ensureQuotedAccess(db, quotingId, quoted.account_id);
  recordOutbound(
    db,
    quoted.account_id,
    quoteAnswerActivity("Accept", quoted.author_uri, ref, stampUri(quoted.author_uri, authorization)),
    now,
  );
  notify(db, { recipientId: quoted.account_id, type: "quote", fromId: actor.id, statusId: quotingId, now });
  return { kind: "answered", reason: "quote-accepted" };
}

function recordAnswer(db: Db, request: QuoteRequestRef, quotedId: string, now: number): void {
  db.run(
    `INSERT INTO quote_requests (activity_uri, actor_uri, instrument_uri, quoted_status_id, answered_at)
		VALUES (?, ?, ?, ?, ?)`,
    request.id,
    request.actorUri,
    request.instrumentUri,
    quotedId,
    now,
  );
}

export function sweepQuoteRequests(db: Db, now: number): void {
  db.run(
    `DELETE FROM quote_requests WHERE activity_uri IN
			(SELECT activity_uri FROM quote_requests WHERE answered_at <= ? ORDER BY answered_at LIMIT ?)`,
    now - RETRACTION_TTL_MS,
    SWEEP_BATCH,
  );
}

export function retireQuoteOf(db: Db, statusId: string, now: number, pending = false): void {
  db.run(
    `UPDATE quotes SET state = 'revoked', authorization_id = NULL, verify_after = NULL, lease_until = NULL,
			need_author = NULL, generation = ${NEW_GENERATION}, updated_at = ?2
		WHERE status_id = ?1 AND (state = 'accepted' OR (?3 AND state = 'pending'))`,
    statusId,
    iso(now),
    pending ? 1 : 0,
  );
}

export type QuoteAuthorization = {
  id: string;
  attributedTo: string;
  interactingObject: string;
  interactionTarget: string;
};

// FEP-044f: ids only, the quote post never embedded. 128 random bits, so stamps cannot be enumerated.
export function quoteAuthorizationOf(
  db: Db,
  { username, authorizationId }: { username: string; authorizationId: string },
): QuoteAuthorization | null {
  const row = db.first<{ author_uri: string; interacting: string; target: string }>(
    `SELECT a.uri AS author_uri, s.uri AS interacting, t.uri AS target
		FROM quotes q INDEXED BY quotes_authorization
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
			CROSS JOIN statuses t INDEXED BY ${STATUSES_ID_INDEX} ON t.id = q.quoted_status_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = t.account_id
			CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
		WHERE q.authorization_id = ?1 AND q.state = 'accepted' AND a.domain IS NULL AND a.username = ?2
			AND ${availableLocalSql("l")} AND t.reblog_of_id IS NULL AND t.visibility IN ${DISTRIBUTABLE_SQL}
			AND NOT EXISTS (SELECT 1 FROM quote_revocations r WHERE r.authorization = ?1)
			AND NOT EXISTS (SELECT 1 FROM accounts qa INDEXED BY ${ACCOUNTS_ID_INDEX} CROSS JOIN inbound_jobs j
				ON j.kind = 'purge' AND j.key = qa.uri
				WHERE qa.id = s.account_id)`,
    authorizationId,
    username,
  );
  return row === undefined
    ? null
    : {
        id: stampUri(row.author_uri, authorizationId),
        attributedTo: row.author_uri,
        interactingObject: row.interacting,
        interactionTarget: row.target,
      };
}

export type RevocableQuote = {
  state: QuoteState;
  authorizationId: string | null;
  quotingUri: string;
  quotingAuthorId: string;
  quotingAuthorUri: string;
};

export function revocableQuote(db: Db, quotedId: string, quotingId: string): RevocableQuote | undefined {
  const row = db.first<{
    state: QuoteState;
    authorization_id: string | null;
    quoting_uri: string;
    quoting_author_id: string;
    quoting_author_uri: string;
  }>(
    `SELECT q.state, q.authorization_id, s.uri AS quoting_uri, s.account_id AS quoting_author_id,
			a.uri AS quoting_author_uri
		FROM quotes q INDEXED BY ${QUOTES_STATUS_INDEX} CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX}
			ON s.id = q.status_id
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE q.status_id = ? AND q.quoted_status_id = ?`,
    quotingId,
    quotedId,
  );
  return row === undefined
    ? undefined
    : {
        state: row.state,
        authorizationId: row.authorization_id,
        quotingUri: row.quoting_uri,
        quotingAuthorId: row.quoting_author_id,
        quotingAuthorUri: row.quoting_author_uri,
      };
}

// Quote#reject!
export function revokeQuoteRow(
  db: Db,
  quotingId: string,
  quotedId: string,
  expected: string | null,
  now: number,
): QuoteState | null {
  return (
    db.first<{ state: QuoteState }>(
      `UPDATE quotes SET state = CASE state WHEN 'accepted' THEN 'revoked' ELSE 'rejected' END,
				authorization_id = NULL, verify_after = NULL, lease_until = NULL, generation = ${NEW_GENERATION},
				updated_at = ?4
			WHERE status_id = ?1 AND quoted_status_id = ?2 AND state IN ('accepted', 'pending')
				AND authorization_id IS ?3
			RETURNING state`,
      quotingId,
      quotedId,
      expected,
      iso(now),
    )?.state ?? null
  );
}

export function answeredRequests(
  db: Db,
  quotingUri: string,
  quotedId: string,
  authorUri: string,
  now: number,
): string[] {
  return db
    .all<{ activity_uri: string }>(
      `SELECT activity_uri FROM quote_requests
			WHERE instrument_uri = ? AND quoted_status_id = ? AND actor_uri = ? AND answered_at > ?
			ORDER BY answered_at, activity_uri LIMIT ?`,
      quotingUri,
      quotedId,
      authorUri,
      now - RETRACTION_TTL_MS,
      MAX_QUOTE_REQUESTS_PER_ACTOR,
    )
    .map((row) => row.activity_uri);
}

// ---------------------------------------------------------------------------------------------------------------
// Authoring: quotes by local users (VIS-28; rows: test/quote-authoring.test.ts concurrency table)
// ---------------------------------------------------------------------------------------------------------------

export type QuotedForPost = {
  id: string;
  uri: string;
  account_id: string;
  local: number;
};

// PostStatusService#attach_quote!
export function recordLocalQuote(
  db: Db,
  quoting: { id: string; uri: string; authorId: string },
  quoted: QuotedForPost,
  now: number,
): QuoteState {
  const state: QuoteState = quoted.local === 1 ? "accepted" : "pending";
  db.run(
    `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, legacy, local,
			authorization_id, activity_uri, hops, generation, updated_at)
		VALUES (?1, ?2, ?3, ?4, ?5, 0, 1, ?6, ?7, 0, ${NEW_GENERATION}, ?8)`,
    quoting.id,
    quoted.uri,
    quoted.id,
    quoted.account_id,
    state,
    quoted.local === 1 && quoted.account_id !== quoting.authorId ? freshAuthorization() : null,
    quoted.local === 1 ? null : quoteRequestUri(quoting.uri),
    iso(now),
  );
  return state;
}

// RES-7
export type NoteQuote = { quotedUri: string | null; stamp: string | null };

export function noteQuote(db: Db, statusId: string): NoteQuote | null {
  const row = db.first<{
    quoted_uri: string | null;
    present: number;
    state: QuoteState;
    authorization_id: string | null;
    approval_uri: string | null;
    author_uri: string | null;
  }>(
    `SELECT q.quoted_uri, t.id IS NOT NULL AS present, q.state, q.authorization_id, q.approval_uri,
			a.uri AS author_uri
		FROM quotes q INDEXED BY ${QUOTES_STATUS_INDEX} LEFT JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
			ON a.id = q.quoted_account_id
			LEFT JOIN statuses t INDEXED BY ${STATUSES_ID_INDEX} ON t.id = q.quoted_status_id AND t.withdrawn = 0
		WHERE q.status_id = ? AND q.local = 1`,
    statusId,
  );
  if (row === undefined) {
    return null;
  }
  const stamp =
    row.state !== "accepted" || row.present !== 1
      ? null
      : row.authorization_id !== null && row.author_uri !== null
        ? stampUri(row.author_uri, row.authorization_id)
        : row.approval_uri;
  return { quotedUri: row.present === 1 ? row.quoted_uri : null, stamp };
}

export function localQuoteOf(db: Db, statusId: string): { quotedStatusId: string | null } | undefined {
  const row = db.first<{ quoted_status_id: string | null }>(
    "SELECT quoted_status_id FROM quotes WHERE status_id = ? AND local = 1",
    statusId,
  );
  return row === undefined ? undefined : { quotedStatusId: row.quoted_status_id };
}

// Mastodon 4.7 matches by id only (quote_request_from_object, activity.rb:152-154).
type AnsweredQuote = { status_id: string; author_id: string };

function answeredQuote(db: Db, actor: { id: string }, requestId: string | null): AnsweredQuote | undefined {
  if (requestId === null || !requestId.endsWith("#quote-request")) {
    return undefined;
  }
  return db.first<AnsweredQuote>(
    `SELECT q.status_id, s.account_id AS author_id
		FROM statuses s INDEXED BY ${STATUSES_URI_INDEX} CROSS JOIN quotes q INDEXED BY ${QUOTES_STATUS_INDEX}
			ON q.status_id = s.id
		WHERE s.uri = ?1 AND s.withdrawn = 0 AND q.local = 1 AND q.activity_uri = ?2 AND q.quoted_account_id = ?3`,
    requestId.slice(0, -"#quote-request".length),
    requestId,
    actor.id,
  );
}

// Mastodon's StatusUpdateDistributionWorker after Accept: no history or edited_at change, so receivers treat it as
// implicit and recheck the stamp.
function recordStampUpdate(db: Db, statusId: string, authorId: string, now: number): void {
  const facts = statusFacts(db, statusId, noteQuote);
  if (facts !== null) {
    recordOutbound(db, authorId, updateActivity(facts, `quote-${crypto.randomUUID()}`), now);
  }
}

// Mastodon's Accept#accept_quote! (accept.rb:47-58 in v4.7.5); rows 7 to 9 and 15. RES-3: a result past
// ACTIVITY_ID_LIMIT is ignored, since every later Note carries it.
export function acceptOurQuote(
  db: Db,
  actor: { id: string; uri: string },
  requestId: string | null,
  result: string | null,
  now: number,
): boolean {
  const quote = answeredQuote(db, actor, requestId);
  if (
    quote === undefined ||
    result === null ||
    !withinIdentityBound(result, ACTIVITY_ID_LIMIT) ||
    !sameOrigin(result, actor.uri) ||
    revoked(db, result, actor.uri) ||
    isDeleted(db, actor.uri, result, now)
  ) {
    return false;
  }
  const changed = db.run(
    `UPDATE OR IGNORE quotes SET state = 'accepted', approval_uri = ?3, verify_after = NULL, lease_until = NULL,
			recheck = 0, need_author = NULL, generation = ${NEW_GENERATION}, updated_at = ?4
		WHERE status_id = ?1 AND local = 1 AND state = 'pending' AND quoted_account_id = ?2`,
    quote.status_id,
    actor.id,
    result,
    iso(now),
  );
  if (changed === 0) {
    return false;
  }
  recordStampUpdate(db, quote.status_id, quote.author_id, now);
  fanOutQuoteChange(db, quote.status_id, now);
  return true;
}

// Mastodon's Quote#reject! runs no update fan-out (reject.rb:37 in v4.7.5). Rows 8 and 9.
export function rejectOurQuote(db: Db, actor: { id: string }, requestId: string | null, now: number): boolean {
  const quote = answeredQuote(db, actor, requestId);
  if (quote === undefined) {
    return false;
  }
  const row = db.first<{ state: QuoteState }>(
    `UPDATE quotes SET state = CASE state WHEN 'accepted' THEN 'revoked' ELSE 'rejected' END, verify_after = NULL,
			lease_until = NULL, recheck = 0, generation = ${NEW_GENERATION}, updated_at = ?3
		WHERE status_id = ?1 AND local = 1 AND state IN ('pending', 'accepted') AND quoted_account_id = ?2
		RETURNING state`,
    quote.status_id,
    actor.id,
    iso(now),
  );
  if (row === undefined) {
    return false;
  }
  if (row.state === "revoked") {
    recordStampUpdate(db, quote.status_id, quote.author_id, now);
  }
  return true;
}

export function holdsLocalStamp(db: Db, actor: { id: string }, approvalUri: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM quotes INDEXED BY quotes_local_stamp
			WHERE approval_uri = ? AND quoted_account_id = ? AND local = 1`,
      approvalUri,
      actor.id,
    ) !== undefined
  );
}

// Row 10. A retraction: no suspension or admission refuses it.
function revokeLocalStamp(
  db: Db,
  actor: { id: string },
  approvalUri: string,
  forward: Record<string, unknown> | null,
  now: number,
): boolean {
  const row = db.first<{ status_id: string; state: QuoteState; author_id: string }>(
    `SELECT q.status_id, q.state, s.account_id AS author_id FROM quotes q INDEXED BY quotes_local_stamp
			CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
		WHERE q.approval_uri = ?1 AND q.quoted_account_id = ?2 AND q.local = 1`,
    approvalUri,
    actor.id,
  );
  if (row === undefined) {
    return false;
  }
  if (row.state === "accepted") {
    db.run(
      `UPDATE quotes SET state = 'revoked', verify_after = NULL, lease_until = NULL, recheck = 0,
				generation = ${NEW_GENERATION}, updated_at = ?2
			WHERE status_id = ?1`,
      row.status_id,
      iso(now),
    );
    recordStampUpdate(db, row.status_id, row.author_id, now);
    fanOutQuoteChange(db, row.status_id, now);
  }
  if (forward !== null) {
    const reach = statusReach(db, row.status_id, noteQuote);
    recordOutbound(
      db,
      row.author_id,
      {
        activity: forward,
        audience: { followers: false, accounts: [] },
        immutable: true,
        reachOf: reach === null ? [] : [reach],
      },
      now,
    );
    db.run(
      `UPDATE quotes SET approval_uri = NULL, generation = ${NEW_GENERATION}, updated_at = ?2 WHERE status_id = ?1`,
      row.status_id,
      iso(now),
    );
  }
  return true;
}

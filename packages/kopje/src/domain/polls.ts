import { writeEach } from "../db/by-ids";
import { ACCOUNTS_ID_INDEX, POLL_VOTES_KEY_INDEX, POLLS_STATUS_INDEX, STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { iso } from "../platform/iso-time";
import { railsBlank } from "../platform/rails-blank";
import { rubyInteger } from "../platform/ruby-integer";
import { rubyToI } from "../platform/ruby-to-i";
import { nextDocumentRevisionSql, pollTimeReadSql, yieldsMoreThan } from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { type PresentInput, resolveApiId } from "./accounts";
import { pollUpdateActivity, recordOutbound, statusFacts, voteActivity } from "./activities";
import { instanceDomainOf } from "./actors";
import { isDistributable, mayVoteSql, viewableStatusId, type Visibility } from "./audience";
import { optionalUserReadOperation, userWriteOperation } from "./auth";
import { type FetchPreparation, fetchPreparation } from "./fetch-preparation";
import { requireExactIncrement } from "./ids";
import { notify } from "./notifications";
import { writeOperation } from "./operation";
import { type Poll, presentPoll, hasEnded } from "./poll-presenter";
import { noteQuote } from "./quotes";
import { MAX_REMOTE_OPTION_LENGTH, MAX_REMOTE_OPTIONS, pollOptionsSql } from "./status-bounds";
import { currentVotesSql } from "./status-rows";

// Polls (Mastodon 4.5's Poll, PollVote, VoteService, the polls controllers, REST::PollSerializer and
// PollExpirationNotifyWorker). Who votes is R27; this module alone reads poll_votes, and shows only counts and a
// viewer's own votes, never who voted.

// PollOptionsValidator and PollExpirationValidator: the limits of a local poll, as the instance entity advertises them.
export const MAX_OPTIONS = 4;
export const MAX_OPTION_CHARS = 50;
export const MIN_EXPIRATION_S = 5 * 60;
// Rails' 1.month.
export const MAX_EXPIRATION_S = 2_629_746;

// RES-4, where Mastodon's PollParser keeps 500 choices, whole. The length holds Mastodon's 50 grapheme clusters at 20
// code units each and Misskey's 50 code units, so a choice either server allows is kept whole.
export { MAX_REMOTE_OPTION_LENGTH, MAX_REMOTE_OPTIONS };

// VoteService#distribute_poll!: one Update carries every vote cast meanwhile.
export const UPDATE_DELAY_MS = 3 * 60 * 1000;

// RES-6.
export const POLL_ROUND = 25;

export type PollRequest = {
  options: string[];
  expiresIn?: string | undefined;
  multiple?: boolean | undefined;
  hideTotals?: boolean | undefined;
};

// `sent` is what an edit compares with the stored poll: the choices as sent and poll[multiple] as Rails casts it.
export type PollInput = {
  options: string[];
  expiresIn: number;
  multiple: boolean;
  hideTotals: boolean;
  sent: PollSent;
};
type PollSent = { options: string[]; multiple: boolean | undefined };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function longerThan(value: string, max: number): boolean {
  if (value.length <= max) {
    return false;
  }
  return yieldsMoreThan(graphemes.segment(value), max);
}

// Mastodon's Poll validations, with its messages in its order (Choices and Deadline are its names for options and
// expires_at).
export function checkPoll(request: PollRequest): PollInput | { error: string } {
  // Poll#prepare_options (options.map(&:strip).compact_blank) and Expireable#expires_in= (interval.present?).
  const options = request.options.map(rubyStrip).filter((option) => !railsBlank(option));
  const errors: string[] = [];
  if (options.length === 0) {
    errors.push("Choices can't be blank");
  }
  const expiresIn =
    request.expiresIn === undefined || railsBlank(request.expiresIn) ? null : rubyToI(request.expiresIn);
  if (expiresIn === null) {
    errors.push("Deadline can't be blank");
  }
  if (options.length <= 1) {
    errors.push("Choices must have more than one item");
  }
  if (options.length > MAX_OPTIONS) {
    errors.push(`Choices can't contain more than ${MAX_OPTIONS} items`);
  }
  if (options.some((option) => longerThan(option, MAX_OPTION_CHARS))) {
    errors.push(`Choices cannot be longer than ${MAX_OPTION_CHARS} characters each`);
  }
  if (new Set(options).size !== options.length) {
    errors.push("Choices contain duplicate items");
  }
  if (expiresIn !== null && expiresIn > MAX_EXPIRATION_S) {
    errors.push("Deadline is too far into the future");
  }
  if (expiresIn !== null && expiresIn < MIN_EXPIRATION_S) {
    errors.push("Deadline is too soon");
  }
  if (errors.length > 0 || expiresIn === null) {
    return { error: `Validation failed: ${errors.join(", ")}` };
  }
  return {
    options,
    expiresIn,
    multiple: request.multiple ?? false,
    hideTotals: request.hideTotals ?? false,
    sent: { options: request.options, multiple: request.multiple },
  };
}

export function isPollInput(value: PollInput | { error: string }): value is PollInput {
  return !("error" in value);
}

export function writePoll(db: Db, statusId: string, poll: PollInput, now: number): void {
  db.run(
    `INSERT INTO polls (status_id, options, tallies, multiple, hide_totals, expires_at, votes_count, voters_count,
			created_at)
		VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
    statusId,
    JSON.stringify(poll.options),
    JSON.stringify(poll.options.map(() => 0)),
    poll.multiple ? 1 : 0,
    poll.hideTotals ? 1 : 0,
    iso(now + poll.expiresIn * 1000),
    iso(now),
  );
}

// Poll#reset_votes!, bounded: the poll moves to its next generation, and the older votes are swept in batches
// (sweepStaleVotes).
function resetPoll(db: Db, statusId: string, removed: boolean): void {
  // Mastodon destroys a poll's notifications with the poll, so the next poll's end notifies again.
  db.run("DELETE FROM notifications WHERE status_id = ? AND type = 'poll'", statusId);
  const row = db.first<{ exact: number }>(
    `UPDATE polls SET generation = generation + 1, stale = 1, removed = ?2, votes_count = 0,
			voters_count = CASE WHEN voters_count IS NULL THEN NULL ELSE 0 END,
			tallies = (SELECT json_group_array(0) FROM json_each(polls.tallies)), update_due_at = NULL,
			ended = CASE WHEN ?2 THEN 1 ELSE 0 END
		WHERE status_id = ?1 RETURNING typeof(generation) = 'integer' AS exact`,
    statusId,
    removed ? 1 : 0,
  );
  requireExactIncrement(row?.exact ?? 1, "a poll's generation");
}

// `same_options` compares the stored choices with `sent` as Ruby's Array#== compares arrays of strings: by bytes,
// neither side stripped, whatever JSON spelling stores them (an import keeps its own).
function livePoll(db: Db, statusId: string, sent: readonly string[]) {
  return db.first<{ multiple: number; removed: number; same_options: number }>(
    `SELECT multiple, removed, json_array_length(options) = json_array_length(?2) AND NOT EXISTS (
				SELECT 1 FROM json_each(options) o
				WHERE o.type <> 'text' OR (?2 ->> o.key) IS NULL OR o.value <> (?2 ->> o.key)) AS same_options
			FROM polls WHERE status_id = ?1`,
    statusId,
    JSON.stringify(sent),
  );
}

// UpdateStatusService#update_poll!: the votes cast are dropped as Mastodon 4.7.5 drops them
// (update_status_service.rb:94), comparing the choices as sent, before Poll#prepare_options strips them.
export function editPoll(db: Db, statusId: string, poll: PollInput | null, now: number): void {
  const row = livePoll(db, statusId, poll?.sent.options ?? []);
  const previous = row?.removed === 0 ? row : undefined;
  if (poll === null) {
    if (previous !== undefined) {
      resetPoll(db, statusId, true);
    }
    return;
  }
  if (row === undefined) {
    writePoll(db, statusId, poll, now);
    return;
  }
  const expiresAt = iso(now + poll.expiresIn * 1000);
  const reset =
    previous !== undefined &&
    (previous.same_options !== 1 ||
      poll.sent.multiple === undefined ||
      previous.multiple !== (poll.sent.multiple ? 1 : 0));
  if (reset) {
    resetPoll(db, statusId, false);
  }
  // PollExpirationNotifyWorker, queued anew.
  db.run(
    `UPDATE polls SET options = ?2, multiple = ?3, hide_totals = ?4, expires_at = ?5, removed = 0,
			ended = CASE WHEN ?5 > ?6 OR removed = 1 THEN 0 ELSE ended END,
			tallies = CASE WHEN json_array_length(tallies) = ?7 THEN tallies ELSE ?8 END
		WHERE status_id = ?1`,
    statusId,
    JSON.stringify(poll.options),
    poll.multiple ? 1 : 0,
    poll.hideTotals ? 1 : 0,
    expiresAt,
    iso(now),
    poll.options.length,
    JSON.stringify(poll.options.map(() => 0)),
  );
}

export function sweepStaleVotes(db: Db, limit: number): number {
  let left = limit;
  const polls = db.all<{ status_id: string; generation: string }>(
    "SELECT status_id, CAST(generation AS TEXT) AS generation FROM polls WHERE stale = 1 ORDER BY status_id LIMIT ?",
    POLL_ROUND,
  );
  for (const poll of polls) {
    if (left <= 0) {
      break;
    }
    left -= writeEach(
      db,
      {
        ids: `SELECT CAST(id AS TEXT) AS id FROM poll_votes INDEXED BY ${POLL_VOTES_KEY_INDEX}
					WHERE poll_id = ?1 AND generation < CAST(?2 AS INTEGER) LIMIT ?3`,
        each: "DELETE FROM poll_votes WHERE id = CAST(?1 AS INTEGER)",
      },
      poll.status_id,
      poll.generation,
      left,
    );
    if (
      db.first(
        `SELECT 1 AS x FROM poll_votes INDEXED BY ${POLL_VOTES_KEY_INDEX} WHERE poll_id = ? AND generation < CAST(? AS INTEGER) LIMIT 1`,
        poll.status_id,
        poll.generation,
      ) === undefined
    ) {
      db.run("UPDATE polls SET stale = 0 WHERE status_id = ?", poll.status_id);
    }
  }
  return limit - left;
}

export function pollOptionsJson(db: Db, statusId: string): string | null {
  return (
    db.first<{ options: string }>(
      `SELECT ${pollOptionsSql("options")} AS options FROM polls WHERE status_id = ? AND removed = 0`,
      statusId,
    )?.options ?? null
  );
}

// R3.
function viewablePoll(db: Db, viewerId: string | null, id: string): string | null {
  const statusId = resolveApiId(db, "statuses", id);
  return statusId === null ? null : viewableStatusId(db, viewerId, statusId);
}

// Poll::MAKE_FETCH_HAPPEN, applied here also to the last refresh attempt.
const MAKE_FETCH_HAPPEN_MS = 60_000;

// By integer arithmetic, so that it equals JavaScript's toISOString in the 24-byte form polls.expires_at holds.
function isoOfMsSql(ms: string): string {
  return `(strftime('%Y-%m-%dT%H:%M:%S', ${ms} / 1000, 'unixepoch') || '.' || printf('%03d', ${ms} % 1000) || 'Z')`;
}

// P1: Mastodon 4.7.5's Poll#possibly_stale? (poll.rb:55-57,113-119), strictly as `last_fetched_at <
// MAKE_FETCH_HAPPEN.ago`, plus Kopje's own: the last attempt (refresh_at) is a minute old too, whatever its outcome.
function pollDueSql(p: string, now: string): string {
  const fetched = pollTimeReadSql(`${p}.fetched_at`, now);
  const attempt = pollTimeReadSql(`${p}.refresh_at`, now);
  return `(${p}.removed = 0
		AND (${fetched} IS NULL OR ${p}.expires_at IS NULL OR ${isoOfMsSql(fetched)} < ${p}.expires_at)
		AND (${fetched} IS NULL OR ${fetched} < ${now} - ${MAKE_FETCH_HAPPEN_MS})
		AND (${attempt} IS NULL OR ${attempt} < ${now} - ${MAKE_FETCH_HAPPEN_MS}))`;
}

// Poll#remote?.
function remotePollSql(p: string): string {
  return `EXISTS (SELECT 1 FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
		CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
		WHERE s.id = ${p}.status_id AND a.domain IS NOT NULL)`;
}

export type PollRead = { poll: Poll; due: boolean };

// Api::V1::PollsController authorizes StatusPolicy#show?.
export const getPoll = optionalUserReadOperation.atStoreTime("storeNow")<
  { id: string; present: PresentInput; storeNow: number },
  PollRead | null
>((db, { id, present, storeNow }, { accountId, now }) => {
  const pollId = viewablePoll(db, accountId, id);
  const poll = pollId === null ? null : presentPoll(db, pollId, accountId, now, present.origin);
  if (pollId === null || poll === null) {
    return null;
  }
  const due =
    accountId !== null &&
    db.first(
      `SELECT 1 AS due FROM polls p WHERE p.status_id = ?1 AND ${pollDueSql("p", "?2")} AND ${remotePollSql("p")}`,
      pollId,
      storeNow,
    ) !== undefined;
  return { poll, due };
});

// The revision is TEXT (DATA-6); the fetch is signed per DATA-7's poll rule.
export type PollReservation = {
  statusId: string;
  uri: string;
  authorUri: string;
  revision: string;
  domain: string;
  signer: string | null;
  prefetch: FetchPreparation | null;
};

// Reserved before any fetch, so a concurrent read finds the poll not due, and the refresh applies only while nothing
// has written the poll since (refreshPoll).
export const reservePollRefresh = userWriteOperation.atStoreTime("storeNow")<
  { id: string; storeNow: number },
  PollReservation | null
>((db, { id, storeNow }, { accountId }) => {
  const statusId = viewablePoll(db, accountId, id);
  const domain = instanceDomainOf(db);
  if (statusId === null || domain === null) {
    return null;
  }
  const reserved = db.first<{ revision: string }>(
    `UPDATE polls SET refresh_at = ?2, revision = ${nextDocumentRevisionSql("revision")}
		WHERE status_id = ?1 AND ${pollDueSql("polls", "?2")} AND ${remotePollSql("polls")}
		RETURNING CAST(revision AS TEXT) AS revision`,
    statusId,
    storeNow,
  );
  if (reserved === undefined) {
    return null;
  }
  const status = db.first<{ uri: string; author_uri: string; visibility: Visibility; reader: string }>(
    `SELECT s.uri, a.uri AS author_uri, s.visibility, r.username AS reader
			FROM statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
			CROSS JOIN accounts r INDEXED BY ${ACCOUNTS_ID_INDEX} ON r.id = ?2
		WHERE s.id = ?1`,
    statusId,
    accountId,
  );
  if (status === undefined) {
    return null;
  }
  const signer = isDistributable(status.visibility) ? null : status.reader;
  return {
    statusId,
    uri: status.uri,
    authorUri: status.author_uri,
    revision: reserved.revision,
    domain,
    signer,
    prefetch: fetchPreparation(db, signer, status.uri),
  };
});

export type VoteResult =
  | { status: "ok"; value: Poll }
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "missing" }
  | { status: "invalid"; error: string };

type VotedPoll = {
  status_id: string;
  status_uri: string;
  author_id: string;
  author_uri: string;
  local: number;
  options: string[];
  multiple: number;
  hide_totals: number;
  expires_at: string | null;
  ended: number;
  // DATA-6.
  generation: string;
  cut_options: number[];
};

// VoteValidator's errors.
function voteErrors(poll: VotedPoll, voterId: string, choice: number, votes: number[], now: string): string[] {
  const errors: string[] = [];
  // A poll the cron has ended stays ended, whatever end a later Update names.
  if (poll.ended === 1 || hasEnded(poll.expires_at, now)) {
    errors.push("The poll has already ended");
  }
  // A remote choice cut to MAX_REMOTE_OPTION_LENGTH: its name would match nothing on its server.
  if (choice < 0 || choice >= poll.options.length || poll.cut_options.includes(choice)) {
    errors.push("The chosen vote option does not exist");
  }
  if (voterId === poll.author_id) {
    errors.push("You cannot vote in your own polls");
  }
  if (poll.multiple === 1 ? votes.includes(choice) : votes.length > 0) {
    errors.push("You have already voted on this poll");
  }
  return errors;
}

function countVotes(
  db: Db,
  pollId: string,
  voterId: string,
  choices: readonly number[],
  first: boolean,
  uri: string | null,
  now: number,
) {
  const ids: string[] = [];
  for (const choice of choices) {
    const row = db.first<{ id: string }>(
      `INSERT INTO poll_votes (poll_id, generation, account_id, choice, uri, created_at)
			VALUES (?1, (SELECT generation FROM polls WHERE status_id = ?1), ?2, ?3, ?4, ?5)
			RETURNING CAST(id AS TEXT) AS id`,
      pollId,
      voterId,
      choice,
      uri,
      iso(now),
    );
    if (row === undefined) {
      throw new Error("the vote was not written");
    }
    ids.push(row.id);
    db.run(
      `UPDATE polls SET tallies = json_set(tallies, ?2, json_extract(tallies, ?2) + 1), votes_count = votes_count + 1
			WHERE status_id = ?1`,
      pollId,
      `$[${String(Math.trunc(choice))}]`,
    );
  }
  if (first) {
    db.run("UPDATE polls SET voters_count = voters_count + 1 WHERE status_id = ? AND voters_count IS NOT NULL", pollId);
  }
  return ids;
}

// DistributePollUpdateWorker.perform_in(3.minutes).
function updateSoon(db: Db, poll: VotedPoll, now: number): void {
  if (poll.local === 1 && poll.hide_totals === 0) {
    db.run(
      "UPDATE polls SET update_due_at = COALESCE(update_due_at, ?) WHERE status_id = ?",
      iso(now + UPDATE_DELAY_MS),
      poll.status_id,
    );
  }
}

// RES-7.
const POLL_AUTHOR = `polls p INDEXED BY ${POLLS_STATUS_INDEX} CROSS JOIN statuses s INDEXED BY ${STATUSES_ID_INDEX}
	ON s.id = p.status_id
	CROSS JOIN accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id`;

function votedPoll(db: Db, pollId: string): VotedPoll | undefined {
  const row = db.first<Omit<VotedPoll, "options" | "cut_options"> & { options: string; cut_options: string }>(
    `SELECT p.status_id, s.uri AS status_uri, s.account_id AS author_id, a.uri AS author_uri, a.domain IS NULL AS local,
			p.options, p.multiple, p.hide_totals, p.expires_at, p.ended, CAST(p.generation AS TEXT) AS generation, p.cut_options
		FROM ${POLL_AUTHOR} WHERE p.status_id = ? AND p.removed = 0`,
    pollId,
  );
  return row === undefined
    ? undefined
    : { ...row, options: JSON.parse(row.options) as string[], cut_options: JSON.parse(row.cut_options) as number[] };
}

function mayVote(db: Db, voterId: string, statusId: string): boolean {
  return (
    db.first(`SELECT 1 AS x FROM statuses s WHERE s.id = ?2 AND ${mayVoteSql("s", "?1")}`, voterId, statusId) !==
    undefined
  );
}

// VoteService (R27, PollPolicy#vote?): the choices are validated in turn, and the first that fails refuses them all,
// as VoteService creates them in one transaction.
export const vote = userWriteOperation<
  { id: string; choices: string[]; now: number; present: PresentInput },
  VoteResult
>((db, input, { accountId }) => {
  const pollId = viewablePoll(db, accountId, input.id);
  const poll = pollId === null ? undefined : votedPoll(db, pollId);
  if (pollId === null || poll === undefined) {
    return { status: "not_found" };
  }
  // Polls::VotesController's set_poll runs before params.require, and VoteService's authorization after.
  if (input.choices.length === 0) {
    return { status: "missing" };
  }
  if (!mayVote(db, accountId, pollId)) {
    return { status: "forbidden" };
  }
  const now = iso(input.now);
  const before = db
    .all<{ choice: number }>(
      "SELECT choice FROM poll_votes WHERE poll_id = ? AND generation = CAST(? AS INTEGER) AND account_id = ?",
      pollId,
      poll.generation,
      accountId,
    )
    .map((row) => row.choice);
  const votes = [...before];
  const choices: number[] = [];
  for (const raw of input.choices) {
    // VoteService's Integer(choice); one it raises on is no choice of the poll (Mastodon answers 500).
    const choice = rubyInteger(raw) ?? -1;
    const errors = voteErrors(poll, accountId, choice, votes, now);
    if (errors.length > 0) {
      return { status: "invalid", error: `Validation failed: ${errors.join(", ")}` };
    }
    votes.push(choice);
    choices.push(choice);
  }
  const ids = countVotes(db, pollId, accountId, choices, before.length === 0, null, input.now);
  if (poll.local === 1) {
    updateSoon(db, poll, input.now);
  } else {
    const actorUri = db.first<{ uri: string }>("SELECT uri FROM accounts WHERE id = ?", accountId)?.uri ?? "";
    choices.forEach((choice, i) => {
      recordOutbound(
        db,
        accountId,
        voteActivity({
          voteUri: `${actorUri}#votes/${ids[i] ?? ""}`,
          actorUri,
          name: poll.options[choice] ?? "",
          statusUri: poll.status_uri,
          authorUri: poll.author_uri,
          authorId: poll.author_id,
        }),
        input.now,
      );
    });
  }
  const value = presentPoll(db, pollId, accountId, now, input.present.origin);
  return value === null ? { status: "not_found" } : { status: "ok", value };
});

export type RemoteVote = { voterId: string; statusId: string; name: string; uri: string; now: number };

// ActivityPub::Activity::Create#poll_vote!, with R27, which Mastodon does not check. A vote never becomes a status.
export function receiveVote(db: Db, input: RemoteVote): boolean {
  const poll = votedPoll(db, input.statusId);
  if (poll === undefined || poll.local !== 1) {
    return false;
  }
  const choice = poll.options.indexOf(input.name);
  if (choice < 0 || !mayVote(db, input.voterId, poll.status_id)) {
    return false;
  }
  const votes = db
    .all<{ choice: number }>(
      "SELECT choice FROM poll_votes WHERE poll_id = ? AND generation = CAST(? AS INTEGER) AND account_id = ?",
      poll.status_id,
      poll.generation,
      input.voterId,
    )
    .map((row) => row.choice);
  if (voteErrors(poll, input.voterId, choice, votes, iso(input.now)).length > 0) {
    return false;
  }
  countVotes(db, poll.status_id, input.voterId, [choice], votes.length === 0, input.uri, input.now);
  updateSoon(db, poll, input.now);
  return true;
}

// A poll an edit removed keeps its row, so a vote that arrives late is still a vote, never a status.
export function isLocalPoll(db: Db, statusId: string): boolean {
  return (
    db.first(`SELECT 1 AS x FROM ${POLL_AUTHOR} WHERE p.status_id = ? AND a.domain IS NULL`, statusId) !== undefined
  );
}

// ActivityPub::Parser::PollParser's reading of a Question.

export type RemotePollInput = {
  options: string[];
  tallies: number[];
  multiple: boolean;
  expiresAt: string | null;
  closedNow: boolean;
  votersCount: number | null;
  cut: number[];
};

// PollParser#significantly_changes?: such a change is an edit of the status, and drops the votes cast.
export function remotePollChanges(db: Db, statusId: string, poll: RemotePollInput | null): boolean {
  const previous = db.first<{ options: string; multiple: number; cut_options: string }>(
    "SELECT options, multiple, cut_options FROM polls WHERE status_id = ? AND removed = 0",
    statusId,
  );
  if (previous === undefined || poll === null) {
    return (previous === undefined) !== (poll === null);
  }
  // A choice lengthened past the cut keeps its stored title, but is another choice on its server.
  return (
    previous.options !== JSON.stringify(poll.options) ||
    previous.multiple !== (poll.multiple ? 1 : 0) ||
    previous.cut_options !== JSON.stringify(poll.cut)
  );
}

export type StoredPoll = "refused" | "removed" | "unchanged" | "written";

// ProcessStatusUpdateService#update_poll!: an implicit update (such as DistributePollUpdateWorker's) changes only the
// counts, the end and the voters of a poll whose choices stay. A poll whose end has been handled is never ended again.
export function storeRemotePoll(
  db: Db,
  statusId: string,
  poll: RemotePollInput | null,
  significant: boolean,
  now: number,
): StoredPoll {
  const row = db.first<{ removed: number }>("SELECT removed FROM polls WHERE status_id = ?", statusId);
  const exists = row !== undefined;
  const live = row?.removed === 0;
  const changes = remotePollChanges(db, statusId, poll);
  if (changes && !significant) {
    return "refused";
  }
  if (poll === null) {
    if (live) {
      resetPoll(db, statusId, true);
    }
    return "removed";
  }
  const options = JSON.stringify(poll.options);
  const tallies = JSON.stringify(poll.tallies);
  const votes = poll.tallies.reduce((sum, n) => sum + n, 0);
  const expiresAt = poll.closedNow ? iso(now) : poll.expiresAt;
  if (!exists) {
    db.run(
      `INSERT INTO polls (status_id, options, tallies, multiple, expires_at, votes_count, voters_count, created_at,
				cut_options)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      statusId,
      options,
      tallies,
      poll.multiple ? 1 : 0,
      expiresAt,
      votes,
      poll.votersCount,
      iso(now),
      JSON.stringify(poll.cut),
    );
    return "written";
  }
  if (changes && live) {
    resetPoll(db, statusId, false);
  }
  return db.run(
    `UPDATE polls SET options = ?2, multiple = ?3, tallies = ?4, votes_count = ?5, voters_count = ?6, expires_at = ?7,
				removed = 0, ended = CASE WHEN removed = 1 THEN 0 ELSE ended END, cut_options = ?8
			WHERE status_id = ?1 AND (removed = 1 OR options IS NOT ?2 OR multiple IS NOT ?3 OR tallies IS NOT ?4
				OR voters_count IS NOT ?6 OR expires_at IS NOT ?7 OR cut_options IS NOT ?8)`,
    statusId,
    options,
    poll.multiple ? 1 : 0,
    tallies,
    votes,
    poll.votersCount,
    expiresAt,
    JSON.stringify(poll.cut),
  ) > 0
    ? "written"
    : "unchanged";
}

// Poll#last_fetched_at, set as process_status_update_service.rb:162 (v4.7.5) sets it. The write moves the poll's
// revision, so a refresh reserved before it applies nothing.
export function markPollFetched(db: Db, statusId: string, stored: StoredPoll, storeNow: number): void {
  if (stored === "written" || stored === "unchanged") {
    db.run("UPDATE polls SET fetched_at = ?2 WHERE status_id = ?1", statusId, storeNow);
  }
}

export function deletePollVotes(db: Db, statusId: string, limit: number): number {
  return limit <= 0
    ? 0
    : writeEach(
        db,
        {
          ids: `SELECT CAST(id AS TEXT) AS id FROM poll_votes INDEXED BY ${POLL_VOTES_KEY_INDEX} WHERE poll_id = ?1 LIMIT ?2`,
          each: "DELETE FROM poll_votes WHERE id = CAST(?1 AS INTEGER)",
        },
        statusId,
        limit,
      );
}

// Counts stay, as Mastodon keeps a poll's cached tallies.
export function deleteAccountVotes(db: Db, accountId: string, limit: number): number {
  return limit <= 0
    ? 0
    : writeEach(
        db,
        {
          ids: "SELECT CAST(id AS TEXT) AS id FROM poll_votes INDEXED BY poll_votes_account WHERE account_id = ?1 LIMIT ?2",
          each: "DELETE FROM poll_votes WHERE id = CAST(?1 AS INTEGER)",
        },
        accountId,
        limit,
      );
}

export function hasPollVotes(db: Db, by: { statusId?: string; accountId?: string }): boolean {
  return (
    db.first(
      `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM poll_votes INDEXED BY ${POLL_VOTES_KEY_INDEX} WHERE poll_id = ?1)
				OR EXISTS (SELECT 1 FROM poll_votes INDEXED BY poll_votes_account WHERE account_id = ?2)`,
      by.statusId ?? null,
      by.accountId ?? null,
    ) !== undefined
  );
}

// R27: both read only `viewer`'s rows and give a status id, never a voter or a choice.

export function ownVotedSql(status: string, viewer: string): string {
  return `EXISTS (SELECT 1 FROM polls p INDEXED BY ${POLLS_STATUS_INDEX} CROSS JOIN ${currentVotesSql(viewer)}
		WHERE p.status_id = ${status} AND p.removed = 0)`;
}

// The cap counts vote rows of any generation and choice; a caller's id bounds apply outside it.
export function ownVotedPollsSql(viewer: string, limit: string): string {
  return `SELECT poll_id AS id FROM poll_votes INDEXED BY poll_votes_account WHERE account_id = ${viewer}
		ORDER BY poll_votes.id DESC LIMIT ${limit}`;
}

function recordPollUpdate(db: Db, statusId: string, authorId: string, now: number): void {
  const facts = statusFacts(db, statusId, noteQuote);
  if (facts !== null) {
    recordOutbound(db, authorId, pollUpdateActivity(facts, now), now);
  }
}

export type PollRound = { ended: number; updated: number; swept: number };

// RES-6.
export const STALE_SWEEP = 500;

// RES-6. A poll is marked ended in the transaction that notifies, so it is notified once. A poll of a withdrawn status
// only leaves its index: no notification, and no Update, which its Delete would have to follow.
export const pollRound = writeOperation<{ now: number }, PollRound>((db, { now }) => {
  const at = iso(now);
  const ending = db.all<{ status_id: string; author_id: string; local: number; withdrawn: number }>(
    `SELECT p.status_id, s.account_id AS author_id, a.domain IS NULL AS local, s.withdrawn
		FROM (SELECT status_id FROM polls WHERE ended = 0 AND expires_at IS NOT NULL AND expires_at < ?1
			ORDER BY expires_at LIMIT ?2) e
		JOIN polls p ON p.status_id = e.status_id JOIN statuses s ON s.id = p.status_id JOIN accounts a ON a.id = s.account_id`,
    at,
    POLL_ROUND,
  );
  for (const poll of ending) {
    db.run("UPDATE polls SET ended = 1, update_due_at = NULL WHERE status_id = ?", poll.status_id);
    if (poll.withdrawn === 1) {
      continue;
    }
    if (poll.local === 1) {
      notify(db, { recipientId: poll.author_id, type: "poll", fromId: poll.author_id, statusId: poll.status_id, now });
      recordPollUpdate(db, poll.status_id, poll.author_id, now);
    }
    const voters = db.all<{ account_id: string }>(
      `SELECT DISTINCT v.account_id FROM polls p
				JOIN poll_votes v ON v.poll_id = p.status_id AND v.generation = p.generation
				JOIN local_accounts l ON l.account_id = v.account_id
			WHERE p.status_id = ?`,
      poll.status_id,
    );
    for (const voter of voters) {
      notify(db, {
        recipientId: voter.account_id,
        type: "poll",
        fromId: poll.author_id,
        statusId: poll.status_id,
        now,
      });
    }
  }
  const due = db.all<{ status_id: string; author_id: string; withdrawn: number }>(
    `SELECT p.status_id, s.account_id AS author_id, s.withdrawn
		FROM (SELECT status_id FROM polls WHERE update_due_at IS NOT NULL AND update_due_at <= ?1
			ORDER BY update_due_at LIMIT ?2) d
		JOIN polls p ON p.status_id = d.status_id JOIN statuses s ON s.id = p.status_id`,
    at,
    POLL_ROUND,
  );
  for (const poll of due) {
    db.run("UPDATE polls SET update_due_at = NULL WHERE status_id = ?", poll.status_id);
    if (poll.withdrawn === 0) {
      recordPollUpdate(db, poll.status_id, poll.author_id, now);
    }
  }
  return { ended: ending.length, updated: due.length, swept: sweepStaleVotes(db, STALE_SWEEP) };
});

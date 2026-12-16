import type { StatusRow } from "../core/model";
import { castVote, pollOf, retalliedPoll, type VoteRefusal } from "../core/poll";
import { notify } from "./notify";
import { all, update } from "./sql";

// The polls statuses carry in poll_json: the votes cast in them and the word of their end. Each mutation runs inside
// one CoreStore transaction.

function savePoll(sql: SqlStorage, statusId: string, pollJson: string | null): void {
  update(sql, "statuses", { poll_json: pollJson }, "id = ?", statusId);
}

// Counts the account's vote for the choices; "missing" for a status without a poll.
export function votePoll(
  sql: SqlStorage,
  voterId: string,
  status: StatusRow,
  choices: readonly number[],
  now: number,
): VoteRefusal | "missing" | null {
  const poll = pollOf(status);
  if (poll === null) {
    return "missing";
  }
  const voted = status.account_id === voterId ? "own" : castVote(poll, voterId, choices, now);
  if (typeof voted === "string") {
    return voted;
  }
  savePoll(sql, status.id, JSON.stringify(voted));
  return null;
}

// The local poll a note answers and the choice the note's name is the title of, which make the note a vote.
export function ballotOf(status: StatusRow | null, name: string | null): { status: StatusRow; choice: number } | null {
  const poll = status === null || status.is_local !== 1 ? null : pollOf(status);
  const choice = poll === null ? -1 : poll.options.findIndex((option) => option.title === name);
  return status === null || choice < 0 ? null : { status, choice };
}

// Another server's poll as that server tells it now (`pollJson`), with the votes cast here kept.
export function retallied(status: StatusRow, pollJson: string | null): string | null {
  const told = pollOf({ poll_json: pollJson });
  return told === null ? null : JSON.stringify(retalliedPoll(pollOf(status), told));
}

const ENDED = `
  SELECT * FROM statuses
  WHERE json_extract(poll_json, '$.told') = 0 AND json_extract(poll_json, '$.expires_at') <= ?`;

// Tells the author and the voters here of each poll that ended by `now`, once.
export function tellOfEndedPolls(sql: SqlStorage, nextId: () => string, now: number): void {
  for (const status of all<StatusRow>(sql, ENDED, now)) {
    const poll = pollOf(status);
    if (poll === null) {
      continue;
    }
    for (const accountId of [status.account_id, ...Object.keys(poll.votes)]) {
      notify(sql, nextId, { accountId, type: "poll", actorId: status.account_id, statusId: status.id });
    }
    savePoll(sql, status.id, JSON.stringify({ ...poll, told: true }));
  }
}

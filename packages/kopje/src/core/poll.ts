import type { StoredEmoji } from "./stored";

// A status's poll as poll_json keeps it, and the rules of voting in one. Pure.

export type StoredPoll = {
  options: { title: string; votes_count: number }[];
  // null for another server's poll that names no end.
  expires_at: number | null;
  multiple: boolean;
  hide_totals: boolean;
  // null for another server's poll that does not count its voters.
  voters_count: number | null;
  // Each voter's choices by account id, as indices of `options`. Of another server's poll only the votes cast here
  // are known; its tallies are the ones its own server tells.
  votes: Record<string, number[]>;
  emojis: StoredEmoji[];
  // Whether the poll's author and voters here were told of its end.
  told: boolean;
};

// A local poll as its author asks for it; it ends `expiresIn` seconds after it is saved.
export type NewPoll = {
  options: string[];
  expiresIn: number;
  multiple: boolean;
  hideTotals: boolean;
  emojis: StoredEmoji[];
};

// "own" for a vote in the voter's own poll, "voted" for a second vote in a single-choice poll or for a choice the
// voter made before.
export type VoteRefusal = "expired" | "invalid" | "voted" | "own";

export function pollOf(status: { poll_json: string | null }): StoredPoll | null {
  return status.poll_json === null ? null : (JSON.parse(status.poll_json) as StoredPoll);
}

export function isExpired(poll: Pick<StoredPoll, "expires_at">, now: number): boolean {
  return poll.expires_at !== null && poll.expires_at <= now;
}

function openPoll(poll: NewPoll, at: number): StoredPoll {
  return {
    options: poll.options.map((title) => ({ title, votes_count: 0 })),
    expires_at: at + poll.expiresIn * 1000,
    multiple: poll.multiple,
    hide_totals: poll.hideTotals,
    voters_count: 0,
    votes: {},
    emojis: poll.emojis,
    told: false,
  };
}

const titlesOf = (poll: StoredPoll) => poll.options.map((option) => option.title);

const sameChoices = (a: StoredPoll, b: StoredPoll) =>
  a.multiple === b.multiple && titlesOf(a).join("\n") === titlesOf(b).join("\n");

// The poll a status has after it was created or edited at `at`. An edit that changes the choices, or how many of
// them a voter may make, starts the count again, as Mastodon's UpdateStatusService does.
export function savedPoll(before: StoredPoll | null, poll: NewPoll | null, at: number): StoredPoll | null {
  const next = poll === null ? null : openPoll(poll, at);
  if (before === null || next === null || !sameChoices(before, next)) {
    return next;
  }
  return { ...next, options: before.options, voters_count: before.voters_count, votes: before.votes };
}

// Another server's poll as that server tells it now, with the votes cast here kept while its choices stay the same.
export function retalliedPoll(before: StoredPoll | null, told: StoredPoll): StoredPoll {
  return before !== null && sameChoices(before, told) ? { ...told, votes: before.votes, told: before.told } : told;
}

const MAX_POLL_VOTERS = 10_000;

export function castVote(
  poll: StoredPoll,
  voterId: string,
  choices: readonly number[],
  now: number,
): StoredPoll | VoteRefusal {
  if (isExpired(poll, now)) {
    return "expired";
  }
  const known = choices.every((choice) => Number.isInteger(choice) && choice >= 0 && choice < poll.options.length);
  const distinct = new Set(choices).size === choices.length;
  if (choices.length === 0 || !known || !distinct || (!poll.multiple && choices.length > 1)) {
    return "invalid";
  }
  const earlier = poll.votes[voterId] ?? [];
  if (earlier.length === 0 && Object.keys(poll.votes).length >= MAX_POLL_VOTERS) {
    return "expired";
  }
  if (poll.multiple ? choices.some((choice) => earlier.includes(choice)) : earlier.length > 0) {
    return "voted";
  }
  return {
    ...poll,
    options: poll.options.map((option, index) =>
      choices.includes(index) ? { ...option, votes_count: option.votes_count + 1 } : option,
    ),
    voters_count: poll.voters_count === null || earlier.length > 0 ? poll.voters_count : poll.voters_count + 1,
    votes: { ...poll.votes, [voterId]: [...earlier, ...choices] },
  };
}

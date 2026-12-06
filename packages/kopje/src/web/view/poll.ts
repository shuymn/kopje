import type { Poll } from "../../domain/poll-presenter";
import type { EmojiField, Inline } from "./emoji";

// A poll as the pages show it (POLL-2): shares only when the presenter showed each choice's count. No page votes.

export type PollOptionView = {
  title: Inline[];
  share: { ratio: number; leading: boolean } | null;
};

export type PollView = {
  options: PollOptionView[];
  turnout: { n: number; voters: boolean };
  expired: boolean;
  expiresAt: string | null;
};

// A share is of the voters for a multiple-choice poll that counts them, as Mastodon's web client divides, else of the
// votes.
export function pollView(poll: Poll, field: () => EmojiField): PollView {
  const shown = poll.options.every((option) => option.votes_count !== null);
  const total = poll.multiple && poll.voters_count !== null ? poll.voters_count : poll.votes_count;
  const most = Math.max(0, ...poll.options.map((option) => option.votes_count ?? 0));
  return {
    options: poll.options.map((option) => ({
      title: field().text(option.title),
      share:
        !shown || option.votes_count === null
          ? null
          : {
              ratio: total > 0 ? Math.min(1, option.votes_count / total) : 0,
              leading: option.votes_count > 0 && option.votes_count === most,
            },
    })),
    turnout:
      poll.voters_count === null ? { n: poll.votes_count, voters: false } : { n: poll.voters_count, voters: true },
    expired: poll.expired,
    expiresAt: poll.expires_at,
  };
}

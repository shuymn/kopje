import type { Poll } from "../domain/poll-presenter";
import { envInMaintenance } from "../platform/config";
import { StoreUnavailableError, WRITE_REFUSALS } from "../platform/store-errors";
import {
  type ApiContext,
  type ApiDeps,
  type ApiHandler,
  authorized,
  optionalCredential,
  present,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { mastodonError, recordNotFound } from "./errors";

// Mastodon 4.5's poll controllers; the Store decides who may see and vote (domain/polls.ts).

// RES-1: a poll has at most 100 choices, and a vote is refused at its first failing choice.
const MAX_CHOICES_READ = 101;

// A signed-in user's read of a remote poll that may be stale refreshes it first, as
// Api::V1::PollsController#refresh_poll does; nothing is fetched while the env's MAINTENANCE is not off.
export const showPoll: ApiHandler = async (c, deps) => {
  const credential = optionalCredential(c, deps);
  const id = c.req.param("id") ?? "";
  const read = authorized(
    await storeCall(c, deps, (s, b) => s.getPoll(b, { credential, id, now: deps.now(), present: present(c) })),
  );
  if (read === null) {
    return recordNotFound();
  }
  if (!read.due || envInMaintenance(c.env) || deps.fetchPoll === undefined) {
    return c.json(read.poll);
  }
  const poll = await refreshed(c, { ...deps, fetchPoll: deps.fetchPoll }, id, read.poll);
  return poll === null ? recordNotFound() : c.json(poll);
};

// The stored poll when the Store refuses a write or nothing is applied. Each credential is taken after any network work
// before it.
async function refreshed(
  c: ApiContext,
  deps: ApiDeps & { fetchPoll: NonNullable<ApiDeps["fetchPoll"]> },
  id: string,
  stored: Poll,
): Promise<Poll | null> {
  try {
    const reservation = authorized(
      await storeCall(c, deps, (s, b) => s.reservePollRefresh(b, { credential: userCredential(c, deps), id })),
    );
    if (reservation === null) {
      return stored;
    }
    const status = await deps.fetchPoll(c.env, reservation);
    if (status === null) {
      return stored;
    }
    const answer = authorized(
      await storeCall(c, deps, (s, b) =>
        s.refreshPoll(b, {
          credential: userCredential(c, deps),
          statusId: reservation.statusId,
          revision: reservation.revision,
          status,
          now: deps.now(),
          origin: new URL(c.req.url).origin,
          present: present(c),
        }),
      ),
    );
    if (answer.quotesDue) {
      await deps.requestJobs?.(c.env);
    }
    return answer.poll;
  } catch (error) {
    if (error instanceof StoreUnavailableError && WRITE_REFUSALS.has(error.reason)) {
      return stored;
    }
    throw error;
  }
}

// Each choice read by Ruby's Integer() (a JSON number by its to_i); none is refused as params.require refuses it.
export const votePoll: ApiHandler = withParams(async (c, deps, p) => {
  const choices = p
    .getAllIntegers("choices")
    .filter((choice) => choice !== "")
    .slice(0, MAX_CHOICES_READ);
  const input = {
    credential: userCredential(c, deps),
    id: c.req.param("id") ?? "",
    choices,
    now: deps.now(),
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.vote(b, input)));
  switch (result.status) {
    case "ok":
      return c.json(result.value);
    case "not_found":
      return recordNotFound();
    case "forbidden":
      return mastodonError(403, "This action is not allowed");
    case "missing":
      return mastodonError(400, "param is missing or the value is empty or invalid: choices");
    case "invalid":
      return mastodonError(422, result.error);
  }
});

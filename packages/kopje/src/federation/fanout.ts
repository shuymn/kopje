import type { Audience, InteractionOutcome, StatusRecord, StoredAccount } from "../core/model";
import { pollOf } from "../core/poll";
import { mentionedIds } from "../core/stored";
import { isDistributable } from "../core/visibility";
import { coreStore } from "../db/core-store";
import type { DeliveryMessage } from "./delivery";
import {
  actorUpdateActivity,
  announceObject,
  type BoostRow,
  deleteActivity,
  type Json,
  likeObject,
  noteActivity,
  sentActivity,
  voteActivity,
} from "./documents";

// What a local account's own actions tell other servers: one Queue message per activity and inbox (delivery.ts),
// to the inboxes CoreStore names for the activity's audience.

// Well under Cloudflare Queues' limits for one sendBatch call (100 messages, 256 KB in all).
const BATCH_SIZE = 25;

async function fanOut(env: Env, senderAccountId: string, activity: Json, audience: Audience): Promise<void> {
  const inboxes = await coreStore(env).deliveryInboxes(audience);
  for (let start = 0; start < inboxes.length; start += BATCH_SIZE) {
    const messages = inboxes.slice(start, start + BATCH_SIZE).map((inboxUrl) => {
      const body: DeliveryMessage = { kind: "ap-deliver", senderAccountId, inboxUrl, activity };
      return { body };
    });
    await env.QUEUE.sendBatch(messages);
  }
}

// A direct status goes to the accounts it mentions alone, each at its own inbox: a shared inbox would hand it to a
// whole server. Any other goes to the author's followers, the mentioned, the author it replies to, and the accounts
// that voted in its poll.
function statusAudience(record: StatusRecord): Audience {
  const mentioned = mentionedIds(record.mentions_json);
  if (record.visibility === "direct") {
    return { followersOf: null, shared: [], personal: mentioned };
  }
  const parentAuthor = record.in_reply_to_account_id === null ? [] : [record.in_reply_to_account_id];
  const voters = Object.keys(pollOf(record)?.votes ?? {});
  return { followersOf: record.account_id, shared: [...mentioned, ...parentAuthor, ...voters], personal: [] };
}

// A public or unlisted boost is announced to the booster's followers and to the boosted status's author.
async function federateBoost(
  env: Env,
  booster: StoredAccount,
  boost: BoostRow,
  original: StatusRecord,
  undo: boolean,
): Promise<void> {
  if (isDistributable(boost.visibility)) {
    const announce = sentActivity(announceObject(boost, booster, original), undo);
    await fanOut(env, booster.id, announce, { followersOf: booster.id, shared: [original.account_id], personal: [] });
  }
}

// A local status as it was created, edited or deleted. Deleting a boost takes its Announce back.
export function federateStatus(env: Env, change: "Create" | "Update" | "Delete", record: StatusRecord): Promise<void> {
  if (record.reblog !== null) {
    return federateBoost(env, record.account, record, record.reblog, true);
  }
  const activity = change === "Delete" ? deleteActivity(record) : noteActivity(record, change);
  return fanOut(env, record.account_id, activity, statusAudience(record));
}

// A local poll's tally after a vote was counted in it, for the poll's audience.
export function federateTally(env: Env, poll: StatusRecord): Promise<void> {
  return fanOut(env, poll.account_id, noteActivity(poll, "Update", Date.now()), statusAudience(poll));
}

// A local account's vote: each choice in another server's poll goes to the poll's author, and one in a local poll
// changes the tally its audience is told.
export async function federateVote(
  env: Env,
  voter: StoredAccount,
  poll: StatusRecord,
  choices: readonly number[],
): Promise<void> {
  if (poll.is_local === 1) {
    return federateTally(env, poll);
  }
  const options = pollOf(poll)?.options ?? [];
  for (const choice of choices) {
    const vote = voteActivity(voter, poll, choice, options[choice]?.title ?? "");
    await fanOut(env, voter.id, vote, { followersOf: null, shared: [], personal: [poll.account_id] });
  }
}

// A local account's favourite or boost, or its undoing: the Like for the status's author alone.
export async function federateInteraction(
  env: Env,
  actor: StoredAccount,
  { target, likeUri, boost }: InteractionOutcome,
  undo: boolean,
): Promise<void> {
  if (likeUri !== null) {
    const like = sentActivity(likeObject(likeUri, actor, target), undo);
    await fanOut(env, actor.id, like, { followersOf: null, shared: [], personal: [target.account_id] });
  }
  if (boost !== null) {
    await federateBoost(env, actor, boost, target, undo);
  }
}

// A local account's profile as it was saved, for the servers of its followers.
export function federateProfile(env: Env, account: StoredAccount): Promise<void> {
  const update = actorUpdateActivity(account, new URL(account.uri).host);
  return fanOut(env, account.id, update, { followersOf: account.id, shared: [], personal: [] });
}

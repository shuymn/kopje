import type { Audience, InteractionOutcome, StatusRecord, StoredAccount } from "../core/model";
import { pollOf } from "../core/poll";
import { addressedIds } from "../core/stored";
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
import { quoteRequestActivity } from "./quote-documents";

// What a local account's own actions tell other servers: one Queue message per activity and inbox (delivery.ts),
// to the inboxes CoreStore names for the activity's audience.

// Cloudflare Queues takes at most 100 messages and 256 KB in one sendBatch call; a batch stays well under both.
const MAX_BATCH_MESSAGES = 25;
const MAX_BATCH_BYTES = 200_000;

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

async function fanOut(
  env: Env,
  senderAccountId: string,
  activity: Json,
  audience: Audience,
  delaySeconds?: number,
): Promise<void> {
  const inboxes = await coreStore(env).deliveryInboxes(audience);
  const activityBytes = jsonBytes(activity);
  const delay = delaySeconds === undefined ? {} : { delaySeconds };
  let batch: MessageSendRequest<DeliveryMessage>[] = [];
  let batchBytes = 0;
  for (const inboxUrl of inboxes) {
    const bytes = activityBytes + jsonBytes({ kind: "ap-deliver", senderAccountId, inboxUrl });
    if (batch.length === MAX_BATCH_MESSAGES || (batch.length > 0 && batchBytes + bytes > MAX_BATCH_BYTES)) {
      await env.QUEUE.sendBatch(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push({ body: { kind: "ap-deliver", senderAccountId, inboxUrl, activity }, ...delay });
    batchBytes += bytes;
  }
  if (batch.length > 0) {
    await env.QUEUE.sendBatch(batch);
  }
}

// A direct status goes to the accounts it addressed alone, each at its own inbox: a shared inbox would hand it to a
// whole server. Any other goes to the author's followers, the addressed, the author it replies to, and the accounts
// that voted in its poll. An account an edit no longer names stays addressed, so it is told of every later edit and
// of the deletion.
function statusAudience(record: StatusRecord): Audience {
  const addressed = addressedIds(record.mentions_json);
  if (record.visibility === "direct") {
    return { followersOf: null, shared: [], personal: addressed };
  }
  const parentAuthor = record.in_reply_to_account_id === null ? [] : [record.in_reply_to_account_id];
  const voters = Object.keys(pollOf(record)?.votes ?? {});
  return { followersOf: record.account_id, shared: [...addressed, ...parentAuthor, ...voters], personal: [] };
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

// Mastodon reads a QuoteRequest only once the Create of the status it asks for attached that status's quote, and takes
// the two from its shared and personal inboxes at the same moment; a request that comes first is dropped unanswered.
const QUOTE_REQUEST_DELAY_SECONDS = 3;

async function requestQuote(env: Env, quoting: StatusRecord): Promise<void> {
  const { quoted } = quoting;
  if (quoting.quote_state === "pending" && quoting.quote_request_uri !== null && quoted !== null) {
    const request = quoteRequestActivity(quoting, quoted);
    const author: Audience = { followersOf: null, shared: [], personal: [quoted.account_id] };
    await fanOut(env, quoting.account_id, request, author, QUOTE_REQUEST_DELAY_SECONDS);
  }
}

// A local status as it was created, edited or deleted. Deleting a boost takes its Announce back.
export async function federateStatus(
  env: Env,
  change: "Create" | "Update" | "Delete",
  record: StatusRecord,
): Promise<void> {
  if (record.reblog !== null) {
    return federateBoost(env, record.account, record, record.reblog, true);
  }
  const activity = change === "Delete" ? deleteActivity(record) : noteActivity(record, change);
  await fanOut(env, record.account_id, activity, statusAudience(record));
  if (change === "Create") {
    await requestQuote(env, record);
  }
}

// A local status as it now reads without an edit, for its audience: a poll's tally after a vote was counted in it,
// or a quote's approval or policy after it changed.
export function federateState(env: Env, status: StatusRecord): Promise<void> {
  return fanOut(env, status.account_id, noteActivity(status, "Update", Date.now()), statusAudience(status));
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
    return federateState(env, poll);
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

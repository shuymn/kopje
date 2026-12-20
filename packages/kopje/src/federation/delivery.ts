import type { FollowOutcome, StoredAccount } from "../core/model";
import type { RelationOutcome } from "../core/relations";
import { logInfo, logWarn } from "../platform/log";
import { SafeFetchError, safeFetch } from "../platform/safe-fetch";
import { blockActivity, followDelivery, type Json } from "./documents";
import { signedBy, signerFor } from "./loader";

// Outbound delivery: one Queue message per activity and inbox, signed with the sender's key when it is consumed.
// Cloudflare Queues owns the retries.

export type DeliveryMessage = {
  kind: "ap-deliver";
  senderAccountId: string | null;
  inboxUrl: string;
  activity: Json;
};

const MAX_RETRY_DELAY_S = 60 * 60;
const DELIVERY_TIMEOUT_MS = 30_000;

export function isDeliveryMessage(body: unknown): body is DeliveryMessage {
  const message = body as Partial<DeliveryMessage> | null;
  return message?.kind === "ap-deliver" && typeof message.inboxUrl === "string" && typeof message.activity === "object";
}

export function retryDelaySeconds(attempts: number): number {
  return Math.min(MAX_RETRY_DELAY_S, 30 * 2 ** Math.max(0, attempts - 1));
}

// Queues a local account's activity for the own inbox of an account on another server; any other pair sends nothing.
export async function deliverToAccount(
  env: Env,
  sender: StoredAccount,
  recipient: StoredAccount,
  activity: Json,
  options?: QueueSendOptions,
): Promise<void> {
  const inboxUrl = recipient.inbox_uri;
  if (sender.is_local !== 1 || recipient.is_local !== 0 || inboxUrl === null) {
    return;
  }
  const message: DeliveryMessage = { kind: "ap-deliver", senderAccountId: sender.id, inboxUrl, activity };
  if (options === undefined) {
    await env.QUEUE.send(message);
  } else {
    await env.QUEUE.send(message, options);
  }
}

// Queues what a follow commit asks to send, for the parties on other servers only.
export async function deliverFollow(env: Env, outcome: FollowOutcome | null): Promise<void> {
  if (outcome === null) {
    return;
  }
  for (const send of outcome.sends) {
    const { sender, recipient, activity } = followDelivery(outcome, send);
    await deliverToAccount(env, sender, recipient, activity);
  }
}

// Queues what a relation change asks to send: the answers to the follows it ended, then the Block or its Undo for an
// account on another server.
export async function deliverRelation(env: Env, outcome: RelationOutcome): Promise<void> {
  for (const follow of outcome.follows) {
    await deliverFollow(env, follow);
  }
  const { account, target, block } = outcome;
  if (block !== null && target !== null) {
    await deliverToAccount(env, account, target, blockActivity(account, target, block));
  }
}

// "retry" for an answer or a failure that may pass (408, 429, 5xx, the network); anything else is final.
export async function deliver(env: Env, message: DeliveryMessage): Promise<"ack" | "retry"> {
  const signer = await signerFor(env, message.senderAccountId);
  if (signer === null) {
    logWarn("kopje.deliver.unsigned", { inbox: message.inboxUrl });
    return "ack";
  }
  try {
    const response = await safeFetch(message.inboxUrl, {
      method: "POST",
      headers: { "content-type": "application/activity+json", accept: "application/activity+json" },
      body: JSON.stringify(message.activity),
      timeoutMs: DELIVERY_TIMEOUT_MS,
      prepare: signedBy(signer),
    });
    await response.body?.cancel();
    const { status } = response;
    logInfo("kopje.deliver.answered", { inbox: message.inboxUrl, status });
    return status === 408 || status === 429 || status >= 500 ? "retry" : "ack";
  } catch (error) {
    const refused = error instanceof SafeFetchError;
    logWarn("kopje.deliver.failed", {
      inbox: message.inboxUrl,
      refused,
      message: error instanceof Error ? error.message : "unknown",
    });
    return refused ? "ack" : "retry";
  }
}

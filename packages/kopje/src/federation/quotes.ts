import type { StoredAccount } from "../core/model";
import type { QuoteAnswer, QuoteRevocation } from "../core/quotes";
import type { DeliveryMessage } from "./delivery";
import type { Json } from "./documents";
import { federateState } from "./fanout";
import { quoteAnswerActivity, stampDeleteActivity } from "./quote-documents";

async function post(env: Env, sender: StoredAccount, recipient: StoredAccount, activity: Json): Promise<void> {
  const inboxUrl = recipient.inbox_uri;
  if (sender.is_local === 1 && recipient.is_local === 0 && inboxUrl !== null) {
    const message: DeliveryMessage = { kind: "ap-deliver", senderAccountId: sender.id, inboxUrl, activity };
    await env.QUEUE.send(message);
  }
}

export async function deliverQuoteAnswer(env: Env, answer: QuoteAnswer | null): Promise<void> {
  if (answer !== null) {
    await post(env, answer.responder, answer.requester, quoteAnswerActivity(answer));
  }
}

export async function federateRevocation(env: Env, author: StoredAccount, revocation: QuoteRevocation): Promise<void> {
  const { quoting, stampUri, requestUri } = revocation;
  if (quoting.is_local === 1) {
    return federateState(env, quoting);
  }
  if (stampUri !== null) {
    await post(env, author, quoting.account, stampDeleteActivity(author, stampUri));
  }
  if (requestUri !== null && quoting.quote_uri !== null) {
    const rejection: QuoteAnswer = {
      verdict: "Reject",
      requestUri,
      responder: author,
      requester: quoting.account,
      quotedUri: quoting.quote_uri,
      quotingUri: quoting.uri,
      stampUri: null,
    };
    await post(env, author, quoting.account, quoteAnswerActivity(rejection));
  }
}

import type { StoredAccount } from "../core/model";
import type { QuoteAnswer, QuoteRevocation } from "../core/quotes";
import { deliverToAccount } from "./delivery";
import { federateState } from "./fanout";
import { quoteAnswerActivity, stampDeleteActivity } from "./quote-documents";

export async function deliverQuoteAnswer(env: Env, answer: QuoteAnswer | null): Promise<void> {
  if (answer !== null) {
    await deliverToAccount(env, answer.responder, answer.requester, quoteAnswerActivity(answer));
  }
}

export async function federateRevocation(env: Env, author: StoredAccount, revocation: QuoteRevocation): Promise<void> {
  const { quoting, stampUri, requestUri } = revocation;
  if (quoting.is_local === 1) {
    return federateState(env, quoting);
  }
  if (stampUri !== null) {
    await deliverToAccount(env, author, quoting.account, stampDeleteActivity(author, stampUri));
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
    await deliverToAccount(env, author, quoting.account, quoteAnswerActivity(rejection));
  }
}

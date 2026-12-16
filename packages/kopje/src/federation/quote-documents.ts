import type { StatusRecord, StoredAccount } from "../core/model";
import type { QuoteAnswer, QuoteStamp } from "../core/quotes";
import { AS_CONTEXT, AS_PUBLIC, type Json, NOTE_CONTEXT, noteObject } from "./documents";

const QUOTE_REQUEST_TERMS = { QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest" };

const STAMP_CONTEXT = [
  AS_CONTEXT,
  {
    QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
    gts: "https://gotosocial.org/ns#",
    interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
    interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
  },
];

export function quoteAuthorizationDocument(stamp: QuoteStamp): Json {
  return { "@context": STAMP_CONTEXT, type: "QuoteAuthorization", ...stamp };
}

export function quoteRequestActivity(quoting: StatusRecord, quoted: StatusRecord): Json {
  return {
    "@context": [...NOTE_CONTEXT, QUOTE_REQUEST_TERMS],
    id: quoting.quote_request_uri,
    type: "QuoteRequest",
    actor: quoting.account.uri,
    to: [quoted.account.uri],
    object: quoted.uri,
    instrument: noteObject(quoting),
  };
}

export function quoteAnswerActivity(answer: QuoteAnswer): Json {
  const { verdict, requestUri, responder, requester, stampUri } = answer;
  return {
    "@context": [AS_CONTEXT, QUOTE_REQUEST_TERMS],
    id: `${responder.uri}#${verdict.toLowerCase()}s/${encodeURIComponent(requestUri)}`,
    type: verdict,
    actor: responder.uri,
    to: [requester.uri],
    object: {
      id: requestUri,
      type: "QuoteRequest",
      actor: requester.uri,
      object: answer.quotedUri,
      instrument: answer.quotingUri,
    },
    ...(stampUri === null ? {} : { result: stampUri }),
  };
}

export function stampDeleteActivity(author: StoredAccount, stampUri: string): Json {
  return {
    "@context": STAMP_CONTEXT,
    id: `${stampUri}#delete`,
    type: "Delete",
    actor: author.uri,
    to: [AS_PUBLIC],
    object: { id: stampUri, type: "QuoteAuthorization", attributedTo: author.uri },
  };
}

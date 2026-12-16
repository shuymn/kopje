import type { InboundActivity, StatusRecord, StatusRefusal, StatusRow } from "../core/model";
import {
  clampedQuotePolicy,
  QUOTE_REQUEST_FRAGMENT,
  type QuoteAnswer,
  type QuoteCase,
  type QuoteClaim,
  type QuotePolicy,
  type QuoteRevocation,
  type QuoteRuling,
  type QuoteStamp,
} from "../core/quotes";
import { findAccount } from "./accounts";
import { approveQuote, localStamp, quoteDenialFor, setQuote } from "./quotes";
import { one, update } from "./sql";
import { ownRow, readStatus, rowOf, visibleRow } from "./statuses";

export function setQuotePolicy(
  sql: SqlStorage,
  id: string,
  accountId: string,
  policy: QuotePolicy,
): StatusRecord | StatusRefusal {
  const row = ownRow(sql, id, accountId);
  if (typeof row === "string" || row.reblog_of_id !== null) {
    return typeof row === "string" ? row : "forbidden";
  }
  update(sql, "statuses", { quote_policy: clampedQuotePolicy(policy, row.visibility) }, "id = ?", id);
  return readStatus(sql, id, accountId) ?? "missing";
}

export function revokeQuote(
  sql: SqlStorage,
  quotedId: string,
  quotingId: string,
  accountId: string,
): QuoteRevocation | StatusRefusal {
  const quoted = visibleRow(sql, quotedId, accountId);
  if (quoted === null) {
    return "missing";
  }
  if (quoted.account_id !== accountId) {
    return "forbidden";
  }
  const quoting = visibleRow(sql, quotingId, accountId);
  if (quoting === null || quoting.quote_id !== quoted.id) {
    return "missing";
  }
  const accepted = quoting.quote_state === "accepted";
  if (accepted) {
    setQuote(sql, quoting, { quote_state: "revoked", quote_approval_uri: null });
  }
  const record = readStatus(sql, quoting.id, accountId);
  return record === null
    ? "missing"
    : {
        quoting: record,
        revoked: accepted,
        stampUri: quoting.quote_approval_uri,
        requestUri: quoting.quote_request_uri,
      };
}

export function quoteCase(sql: SqlStorage, statusId: string): QuoteCase | null {
  const quoting = rowOf(sql, statusId);
  if (quoting === null || quoting.quote_uri === null) {
    return null;
  }
  const quoted = rowOf(sql, quoting.quote_uri, "uri");
  const author = quoted === null ? null : findAccount(sql, "id", quoted.account_id);
  return { quoting, quoted, quotedAuthorUri: author?.uri ?? null };
}

function ruleLocalQuote(sql: SqlStorage, nextId: () => string, quoting: StatusRow, quoted: StatusRow): string | null {
  if (quoting.quote_state !== "pending") {
    return quoting.quote_state === "accepted" && quoting.quote_id === quoted.id ? quoting.quote_approval_uri : null;
  }
  const denied = quoting.visibility === "direct" || quoteDenialFor(sql, quoted, quoting.account_id) !== null;
  const stampUri = denied ? null : localStamp(sql, nextId, quoted);
  if (stampUri === null) {
    setQuote(sql, quoting, { quote_id: quoted.id, quote_state: "rejected", quote_approval_uri: null });
    return null;
  }
  approveQuote(sql, nextId, quoting, quoted, stampUri);
  return stampUri;
}

export function settleQuote(sql: SqlStorage, nextId: () => string, ruling: QuoteRuling): StatusRecord | null {
  const quoting = rowOf(sql, ruling.statusId);
  const quoted = rowOf(sql, ruling.quoteUri, "uri");
  if (quoting === null || quoted === null || quoting.quote_uri !== ruling.quoteUri) {
    return null;
  }
  const { evidence } = ruling;
  if (quoted.is_local === 1) {
    ruleLocalQuote(sql, nextId, quoting, quoted);
  } else if (evidence?.state === "accepted") {
    approveQuote(sql, nextId, quoting, quoted, evidence.stampUri);
  } else if (evidence !== null) {
    setQuote(sql, quoting, { quote_id: quoted.id, quote_state: evidence.state, quote_approval_uri: null });
  }
  return readStatus(sql, quoting.id, quoting.account_id);
}

type Inbound<Kind> = InboundActivity & { kind: Kind };

export function answerQuoteRequest(
  sql: SqlStorage,
  nextId: () => string,
  request: Inbound<"quote-request">,
  quotingId: string | null,
): QuoteAnswer | null {
  const requester = findAccount(sql, "uri", request.actorUri);
  const quoted = rowOf(sql, request.targetUri, "uri");
  const responder = quoted === null ? null : findAccount(sql, "id", quoted.account_id);
  if (requester === null || quoted === null || responder === null || responder.is_local !== 1) {
    return null;
  }
  const noted = quotingId === null ? null : rowOf(sql, quotingId);
  const quoting = noted?.account_id === requester.id && noted.quote_uri === quoted.uri ? noted : null;
  const stampUri = quoting === null ? null : ruleLocalQuote(sql, nextId, quoting, quoted);
  if (quoting !== null) {
    update(sql, "statuses", { quote_request_uri: request.id }, "id = ?", quoting.id);
  }
  return {
    verdict: stampUri === null ? "Reject" : "Accept",
    requestUri: request.id,
    responder,
    requester,
    quotedUri: quoted.uri,
    quotingUri: request.note.status.uri,
    stampUri,
  };
}

export function receiveQuoteAnswer(sql: SqlStorage, answer: Inbound<"accept" | "reject">): QuoteClaim | null {
  if (!answer.objectUri.endsWith(QUOTE_REQUEST_FRAGMENT)) {
    return null;
  }
  const quoting = rowOf(sql, answer.objectUri.slice(0, -QUOTE_REQUEST_FRAGMENT.length), "uri");
  const quoted = quoting === null || quoting.quote_id === null ? null : rowOf(sql, quoting.quote_id);
  const author = quoted === null ? null : findAccount(sql, "id", quoted.account_id);
  const asked = quoting?.is_local === 1 && quoting.quote_request_uri === answer.objectUri;
  if (quoting === null || !asked || author?.uri !== answer.actorUri) {
    return null;
  }
  if (answer.kind === "accept") {
    const awaited = quoting.quote_state === "pending" && answer.resultUri !== null;
    return awaited ? { statusId: quoting.id, stampUri: answer.resultUri } : null;
  }
  if (quoting.quote_state === "pending" || quoting.quote_state === "accepted") {
    const state = quoting.quote_state === "pending" ? "rejected" : "revoked";
    setQuote(sql, quoting, { quote_state: state, quote_approval_uri: null });
  }
  return null;
}

export function stampedQuote(sql: SqlStorage, stampUri: string): QuoteStamp | null {
  const quoting = one<StatusRow>(
    sql,
    "SELECT * FROM statuses WHERE quote_approval_uri = ? AND quote_state = 'accepted'",
    stampUri,
  );
  const quoted = quoting === null || quoting.quote_id === null ? null : rowOf(sql, quoting.quote_id);
  const author = quoted === null ? null : findAccount(sql, "id", quoted.account_id);
  return quoting === null || quoted === null || author === null
    ? null
    : { id: stampUri, attributedTo: author.uri, interactingObject: quoting.uri, interactionTarget: quoted.uri };
}

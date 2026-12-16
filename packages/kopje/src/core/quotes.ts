import type { AccountRow, StatusRecord, StatusRow, StoredAccount } from "./model";
import { isDistributable, type Visibility } from "./visibility";

export const QUOTE_POLICIES = ["public", "followers", "following", "nobody"] as const;

export type QuotePolicy = (typeof QUOTE_POLICIES)[number];

export const AUTHOR_QUOTE_POLICIES: readonly QuotePolicy[] = ["public", "followers", "nobody"];

export type QuoteState = "pending" | "accepted" | "rejected" | "revoked" | "deleted" | "unauthorized";

export type QuoteRefusal = "unquotable" | "quote-denied";

export type QuoteRelation = { blocked: boolean; quoterFollowsAuthor: boolean; authorFollowsQuoter: boolean };

type Quotable = Pick<StatusRow, "account_id" | "visibility" | "reblog_of_id" | "quote_policy">;

type Quoting = Pick<StatusRow, "quote_id" | "quote_state" | "visibility" | "reblog_of_id">;

export function isQuotePolicy(value: string): value is QuotePolicy {
  return (QUOTE_POLICIES as readonly string[]).includes(value);
}

export function clampedQuotePolicy(policy: string, visibility: Visibility): QuotePolicy {
  return isDistributable(visibility) && isQuotePolicy(policy) ? policy : "nobody";
}

export function quoteDenial(target: Quotable, quoterId: string, relation: () => QuoteRelation): QuoteRefusal | null {
  if (target.reblog_of_id !== null || target.visibility === "direct") {
    return "unquotable";
  }
  if (target.account_id === quoterId) {
    return null;
  }
  if (!isDistributable(target.visibility)) {
    return "quote-denied";
  }
  const { blocked, quoterFollowsAuthor, authorFollowsQuoter } = relation();
  const admitted =
    target.quote_policy === "public" ||
    (target.quote_policy === "followers" && quoterFollowsAuthor) ||
    (target.quote_policy === "following" && authorFollowsQuoter);
  return admitted && !blocked ? null : "quote-denied";
}

export function countsAsQuote(quoting: Quoting): boolean {
  return (
    quoting.quote_id !== null &&
    quoting.quote_state === "accepted" &&
    quoting.reblog_of_id === null &&
    isDistributable(quoting.visibility)
  );
}

export type QuoteApprovers = { everyone: boolean; collections: string[] };

export function approversPolicy(
  approvers: QuoteApprovers | null,
  author: Pick<AccountRow, "followers_uri" | "following_uri">,
): QuotePolicy {
  if (approvers === null) {
    return "nobody";
  }
  if (approvers.everyone) {
    return "public";
  }
  const names = (collection: string | null) => collection !== null && approvers.collections.includes(collection);
  if (names(author.followers_uri)) {
    return "followers";
  }
  return names(author.following_uri) ? "following" : "nobody";
}

export type RemoteQuote = { uri: string | null; stampUri: string | null; approvers: QuoteApprovers | null };

export type QuoteClaim = { statusId: string; stampUri: string | null };

export type QuoteCheck = QuoteClaim & { kind: "verify-quote"; domain: string };

type Checked = Pick<StatusRow, "id" | "is_local" | "quote_uri" | "quote_state" | "quote_approval_uri">;

export function quoteCheck(status: Checked | null, stampUri: string | null, domain: string): QuoteCheck | null {
  if (status === null || status.is_local === 1 || status.quote_uri === null) {
    return null;
  }
  const unsettled = status.quote_state === "pending" || (stampUri !== null && stampUri !== status.quote_approval_uri);
  return unsettled ? { kind: "verify-quote", domain, statusId: status.id, stampUri } : null;
}

export type QuoteCase = { quoting: StatusRow; quoted: StatusRow | null; quotedAuthorUri: string | null };

export type QuoteEvidence = { state: "accepted" | "revoked" | "unauthorized"; stampUri: string | null };

export type QuoteRuling = { statusId: string; quoteUri: string; evidence: QuoteEvidence | null };

export type QuoteAnswer = {
  verdict: "Accept" | "Reject";
  requestUri: string;
  responder: StoredAccount;
  requester: StoredAccount;
  quotedUri: string;
  quotingUri: string;
  stampUri: string | null;
};

export type QuoteRevocation = {
  quoting: StatusRecord;
  revoked: boolean;
  stampUri: string | null;
  requestUri: string | null;
};

export type QuoteStamp = { id: string; attributedTo: string; interactingObject: string; interactionTarget: string };

export const QUOTE_REQUEST_FRAGMENT = "#quote-request";

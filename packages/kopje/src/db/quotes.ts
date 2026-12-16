import type { StatusRow } from "../core/model";
import { countsAsQuote, quoteDenial, type QuoteRefusal } from "../core/quotes";
import { sameOrigin } from "../platform/http-url";
import { isFollowing } from "./follows";
import { notify } from "./notify";
import { all, one, update } from "./sql";
import { isBlocking } from "./viewer";

type QuoteLink = Pick<StatusRow, "quote_id" | "quote_uri" | "quote_state" | "quote_approval_uri" | "quote_request_uri">;

export function quoteDenialFor(sql: SqlStorage, target: StatusRow, quoterId: string): QuoteRefusal | null {
  return quoteDenial(target, quoterId, () => ({
    blocked: isBlocking(sql, target.account_id, quoterId) || isBlocking(sql, quoterId, target.account_id),
    quoterFollowsAuthor: isFollowing(sql, quoterId, target.account_id),
    authorFollowsQuoter: isFollowing(sql, target.account_id, quoterId),
  }));
}

export function mayQuote(sql: SqlStorage, target: StatusRow, viewerId: string | null): boolean {
  return viewerId !== null && quoteDenialFor(sql, target, viewerId) === null;
}

function countQuote(sql: SqlStorage, quoting: StatusRow, by: 1 | -1): void {
  if (countsAsQuote(quoting)) {
    sql.exec("UPDATE statuses SET quotes_count = max(0, quotes_count + ?) WHERE id = ?", by, quoting.quote_id);
  }
}

export function setQuote(sql: SqlStorage, quoting: StatusRow, link: Partial<QuoteLink>): StatusRow {
  const linked = { ...quoting, ...link };
  countQuote(sql, quoting, -1);
  update(sql, "statuses", link, "id = ?", quoting.id);
  countQuote(sql, linked, 1);
  return linked;
}

export function approveQuote(
  sql: SqlStorage,
  nextId: () => string,
  quoting: StatusRow,
  quoted: StatusRow,
  stampUri: string | null,
): StatusRow {
  const approved = setQuote(sql, quoting, {
    quote_id: quoted.id,
    quote_state: "accepted",
    quote_approval_uri: stampUri,
  });
  notify(sql, nextId, {
    accountId: quoted.account_id,
    type: "quote",
    actorId: quoting.account_id,
    statusId: quoting.id,
  });
  return approved;
}

export function localStamp(sql: SqlStorage, nextId: () => string, quoted: StatusRow): string | null {
  const author = one<{ uri: string }>(sql, "SELECT uri FROM accounts WHERE id = ? AND is_local = 1", quoted.account_id);
  return author === null ? null : `${author.uri}/quote_authorizations/${nextId()}`;
}

export function releaseQuotes(sql: SqlStorage, removed: StatusRow): void {
  countQuote(sql, removed, -1);
  sql.exec(
    "UPDATE statuses SET quote_id = NULL, quote_state = 'deleted', quote_approval_uri = NULL WHERE quote_id = ?",
    removed.id,
  );
}

export function notifyQuotedEdit(
  sql: SqlStorage,
  nextId: () => string,
  edited: Pick<StatusRow, "id" | "account_id">,
  editedAt: number,
): void {
  const quoting = all<{ id: string; account_id: string }>(
    sql,
    "SELECT id, account_id FROM statuses WHERE quote_id = ? AND quote_state = 'accepted' AND is_local = 1",
    edited.id,
  );
  for (const { id, account_id: accountId } of quoting) {
    notify(sql, nextId, { accountId, type: "quoted_update", actorId: edited.account_id, statusId: id }, editedAt);
  }
}

export function linkRemoteQuote(sql: SqlStorage, quoting: StatusRow, quoteUri: string | null): void {
  if (quoting.quote_uri === quoteUri) {
    return;
  }
  const quoted = quoteUri === null ? null : one<{ id: string }>(sql, "SELECT id FROM statuses WHERE uri = ?", quoteUri);
  setQuote(sql, quoting, {
    quote_id: quoted?.id ?? null,
    quote_uri: quoteUri,
    quote_state: quoteUri === null ? null : "pending",
    quote_approval_uri: null,
    quote_request_uri: null,
  });
}

const STAMPED = `
  SELECT s.*, a.uri AS quoted_author_uri FROM statuses s
  LEFT JOIN statuses q ON q.id = s.quote_id LEFT JOIN accounts a ON a.id = q.account_id
  WHERE s.quote_approval_uri = ?`;

export function revokeStamp(sql: SqlStorage, stampUri: string, actorUri: string): boolean {
  const stamped = sameOrigin(stampUri, actorUri)
    ? all<StatusRow & { quoted_author_uri: string | null }>(sql, STAMPED, stampUri).filter(
        (quoting) => (quoting.quoted_author_uri ?? actorUri) === actorUri,
      )
    : [];
  for (const { quoted_author_uri: _author, ...quoting } of stamped) {
    setQuote(sql, quoting, { quote_state: "revoked", quote_approval_uri: null });
  }
  return stamped.length > 0;
}

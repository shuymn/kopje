import type { Db } from "../db/sql";
import { parseAddress } from "../platform/domain-name";
import { httpUrl } from "../platform/http-url";
import { followAccount } from "./account-actions";
import {
  type Account,
  accountByAddress,
  type Present,
  presentAccountById,
  presentFor,
  resolveAccountId,
} from "./accounts";
import { instanceDomainOf } from "./actors";
import { availableSql, viewableStatusId } from "./audience";
import { contextOf, userWriteOperation } from "./auth";
import { type ResolveInput, type StoredResolution, storeResolved } from "./remote-statuses";
import { presentStatus, type Status } from "./status-presenter";
import { localUsername } from "./web-pages/site";
import { statusTarget, targetStatus } from "./web-pages/status";

// /authorize_interaction (WEB-4, VIS-4): each write runs in the signed-in session's transaction, so a session revoked
// while the Worker fetched is refused. A remote URL that resolves nothing shows no stored status, as Mastodon's
// ResolveURLService without on_behalf_of (authorize_interactions_controller.rb:33).

export type InteractionTarget =
  | { kind: "account"; account: Account }
  | { kind: "status"; status: Status }
  | { kind: "not_found" };

export type InteractionResult = { target: InteractionTarget; jobsPending: boolean };

// VIS-4: a local status only if an anonymous viewer may see it.
function localTarget(db: Db, query: string, present: Present): StoredResolution {
  const none: StoredResolution = { kind: "none" };
  const domain = instanceDomainOf(db);
  if (domain === null) {
    return none;
  }
  const account = (username: string | null): StoredResolution =>
    username === null || username === ""
      ? none
      : { kind: "account", id: accountByAddress(db, username, null, present)?.id };
  const address = parseAddress(query);
  if (address !== null) {
    return address.domain === domain ? account(address.username) : none;
  }
  const url = httpUrl(query);
  if (url === null || url.host !== domain) {
    return none;
  }
  const status = statusTarget(query, domain);
  if (status !== null) {
    const row = targetStatus(db, status);
    return row === undefined ? none : { kind: "status", id: row.id };
  }
  const profile = /^\/(@[^/]+)\/?$/.exec(url.pathname);
  if (profile === null) {
    return none;
  }
  try {
    return account(localUsername(decodeURIComponent(profile[1] ?? ""), domain));
  } catch {
    return none;
  }
}

export const resolveInteraction = userWriteOperation.atStoreTime("storeNow")<ResolveInput, InteractionResult>((
  db,
  input,
  { accountId },
) => {
  const present = presentFor(input.present, accountId);
  const fetched = storeResolved(db, input, false);
  const stored =
    fetched.kind === "none" && input.resolved.kind === "local" ? localTarget(db, input.query, present) : fetched;
  const notFound: InteractionResult = { target: { kind: "not_found" }, jobsPending: false };
  switch (stored.kind) {
    case "none":
      return notFound;
    case "collection":
      return { ...notFound, jobsPending: stored.jobsPending === true };
    case "account": {
      const { id } = stored;
      const available = id !== undefined && db.first(`SELECT 1 AS ok WHERE ${availableSql("?1")}`, id) !== undefined;
      const account = available ? presentAccountById(db, id, present) : undefined;
      return account === undefined
        ? notFound
        : { target: { kind: "account", account }, jobsPending: stored.jobsPending === true };
    }
    case "status": {
      const visible = stored.id === undefined ? null : viewableStatusId(db, null, stored.id);
      const status =
        visible === null
          ? null
          : presentStatus(db, visible, { ...input.present, page: true, viewer: contextOf(null, input.now) });
      return {
        target: status === null ? { kind: "not_found" } : { kind: "status", status },
        jobsPending: stored.jobsPending === true,
      };
    }
  }
});

export type FollowOutcome = "followed" | "requested" | "already_requested" | "refused" | "pending" | "not_found";

export type WebFollowResult = { outcome: FollowOutcome; account: Account | null };

export type WebFollowInput = { target: string; now: number; present: ResolveInput["present"] };

export const webFollow = userWriteOperation<WebFollowInput, WebFollowResult>((db, input, { accountId }) => {
  const targetId = resolveAccountId(db, input.target);
  if (targetId === null) {
    return { outcome: "not_found", account: null };
  }
  const before = db.first<{ state: string }>(
    "SELECT state FROM follows WHERE account_id = ? AND target_account_id = ?",
    accountId,
    targetId,
  );
  const result = followAccount(db, { target: targetId, now: input.now }, accountId);
  const named = (outcome: FollowOutcome): WebFollowResult => ({
    outcome,
    account: presentAccountById(db, targetId, presentFor(input.present, accountId)) ?? null,
  });
  switch (result.status) {
    case "not_found":
      return { outcome: "not_found", account: null };
    case "pending":
      return named("pending");
    case "forbidden":
    case "invalid":
    case "unavailable":
      return named("refused");
    case "ok":
      if (result.relationship.following) {
        return named("followed");
      }
      if (result.relationship.requested) {
        return named(before?.state === "pending" ? "already_requested" : "requested");
      }
      return named("refused");
  }
});

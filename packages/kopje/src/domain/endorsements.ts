import type { Db } from "../db/sql";
import {
  type Account,
  type AccountAdmission,
  type Page,
  type PageQuery,
  type Present,
  presentFor,
  type PresentInput,
  type RelationshipResult,
  relationshipResult,
  routeAccountId,
} from "./accounts";
import { endorsementListedSql, endorsementsShownSql } from "./audience";
import { optionalUserReadOperation, userReadOperation, userWriteOperation } from "./auth";
import { ownedAccountsPage, ownedAccountsWindow } from "./lists";

// Endorsed accounts (Mastodon's AccountPin). A local user endorses only accounts it follows
// (AccountPin#validate_follow_relationship); when the follow ends, the endorsement goes with it (trigger of
// 0014_account_notes_and_pins, as Follow#remove_endorsements). Endorsements are public (R28) and not federated:
// Mastodon's actor has no endorsements collection.

// limit=0 answers every endorsement in Mastodon (EndorsementsController#unlimited?); Kopje stops here, newest by
// account id, and at ANSWER_BYTES (RES-3).
export const MAX_ENDORSEMENTS_ANSWERED = 1_000;

// accounts.pin_errors.following, as ActiveRecord::RecordInvalid words it.
export const NOT_FOLLOWING = "You must be already following the person you want to endorse";

export type EndorseResult = RelationshipResult | { status: "invalid"; errors: string[] };

// AccountPin.find_or_create_by!: an existing endorsement stays; a new one needs the viewer's accepted follow.
export const endorse = userWriteOperation<{ target: string; now: number }, EndorseResult>(
  (db, { target, now }, { accountId: viewerId }) => {
    const id = routeAccountId(db, target);
    if (id === null) {
      return { status: "not_found" };
    }
    const row = db.first<{ endorsed: number; following: number }>(
      `SELECT EXISTS (SELECT 1 FROM account_pins WHERE account_id = ?1 AND target_account_id = ?2) AS endorsed,
				EXISTS (SELECT 1 FROM follows WHERE account_id = ?1 AND target_account_id = ?2 AND state = 'accepted')
					AS following`,
      viewerId,
      id,
    );
    if (row?.endorsed !== 1) {
      if (row?.following !== 1) {
        return { status: "invalid", errors: [NOT_FOLLOWING] };
      }
      db.run(
        "INSERT INTO account_pins (account_id, target_account_id, created_at) VALUES (?, ?, ?)",
        viewerId,
        id,
        new Date(now).toISOString(),
      );
    }
    return relationshipResult(db, viewerId, id, now);
  },
);

export const unendorse = userWriteOperation<{ target: string; now: number }, RelationshipResult>(
  (db, { target, now }, { accountId: viewerId }) => {
    const id = routeAccountId(db, target);
    if (id === null) {
      return { status: "not_found" };
    }
    db.run("DELETE FROM account_pins WHERE account_id = ? AND target_account_id = ?", viewerId, id);
    return relationshipResult(db, viewerId, id, now);
  },
);

// Through account_pins' primary key (account_id, target_account_id).
const endorsedCandidates = (order: "ASC" | "DESC") => `SELECT p.target_account_id AS id FROM account_pins p
	WHERE p.account_id = ?1 AND p.target_account_id < ?2 AND p.target_account_id > ?3
	ORDER BY p.target_account_id ${order} LIMIT ?4`;

function endorsementsShown(db: Db, owner: string): boolean {
  return db.first(`SELECT 1 AS shown WHERE ${endorsementsShownSql("?1")}`, owner) !== undefined;
}

// Paged by account id (paginate_by_max_id, and min_id as the other account lists); page null reads up to
// MAX_ENDORSEMENTS_ANSWERED within ANSWER_BYTES.
function endorsedPage(
  db: Db,
  owner: string,
  query: { page: PageQuery | null; from?: string | undefined; present: Present },
): Page<Account> {
  if (!endorsementsShown(db, owner)) {
    return { items: [], newest: null, oldest: null };
  }
  return ownedAccountsPage(
    db,
    owner,
    endorsedCandidates,
    endorsementListedSql("a.id"),
    query,
    MAX_ENDORSEMENTS_ANSWERED,
  );
}

// R28 does not depend on a viewer. Admitted by `admission` (the API answer's by default).
export function accountEndorsementsWithin(
  db: Db,
  owner: string,
  query: { page: PageQuery; present: Present },
  admission?: AccountAdmission,
): { page: Page<Account>; more: boolean } {
  if (!endorsementsShown(db, owner)) {
    return { page: { items: [], newest: null, oldest: null }, more: false };
  }
  return ownedAccountsWindow(db, owner, endorsedCandidates, endorsementListedSql("a.id"), query, admission);
}

export const listEndorsements = userReadOperation<
  { page: PageQuery | null; from?: string | undefined; present: PresentInput },
  Page<Account>
>((db, { present, ...query }, { accountId }) =>
  endorsedPage(db, accountId, { ...query, present: presentFor(present, accountId) }),
);

// Null when no account has the id.
export const accountEndorsements = optionalUserReadOperation<
  { account: string; page: PageQuery; present: PresentInput },
  Page<Account> | null
>((db, { account, page, present }, { accountId: viewerId }) => {
  const id = routeAccountId(db, account);
  return id === null ? null : accountEndorsementsWithin(db, id, { page, present: presentFor(present, viewerId) }).page;
});

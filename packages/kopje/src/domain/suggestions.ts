import { presentedCountSql } from "../platform/stored-bounds";
import { type Account, accountsOf, admitAccounts, presentFor, type PresentInput, resolveAccountId } from "./accounts";
import { admit, ARRAY_ANSWER_BYTES } from "./answer-budget";
import { listedForSql, suggestionCandidateSql, suggestionSourceSql } from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";

// R39: friends-of-friends suggestions; ranking and windows: docs/visibility.md, "Suggestions".
// RES-7: seek both follows_following windows independently of planner statistics; do not sort edges
// before the cutoff. Apply R12 to each candidate before ranking.

export const SUGGESTION_SOURCES = 1000;
export const SUGGESTION_EDGES_PER_SOURCE = 100;
export const SUGGESTION_EDGES = 10_000;
export const SUGGESTIONS_KEPT = 40;

export const SUGGESTIONS_DEFAULT_LIMIT = 40;
export const SUGGESTIONS_MAX_LIMIT = 80;

// REST::SuggestionSerializer: friends_of_friends is shown with the legacy source past_interactions.
export type Suggestion = { source: "past_interactions"; sources: ["friends_of_friends"]; account: Account };

export type SuggestionsInput = { version: 1 | 2; offset: number; limit: number; present: PresentInput };

function windowStartSql(owner: string, n: number, alias: string): string {
  return `coalesce((SELECT id FROM follows ${alias} INDEXED BY follows_following
		WHERE ${alias}.account_id = ${owner} AND ${alias}.state = 'accepted'
		ORDER BY ${alias}.id DESC LIMIT 1 OFFSET ${n - 1}), 0)`;
}

const KEPT_SQL = `WITH
	edges(x) AS (
		SELECT e.target_account_id
		FROM follows f INDEXED BY follows_following
		CROSS JOIN follows e INDEXED BY follows_following
		WHERE f.account_id = ?1 AND f.state = 'accepted' AND f.id >= ${windowStartSql("?1", SUGGESTION_SOURCES, "fs")}
			AND ${suggestionSourceSql("f.target_account_id", "?1")}
			AND e.account_id = f.target_account_id AND e.state = 'accepted'
			AND e.id >= ${windowStartSql("f.target_account_id", SUGGESTION_EDGES_PER_SOURCE, "es")}
		ORDER BY f.id DESC, e.id DESC
		LIMIT ${SUGGESTION_EDGES}),
	grouped(x, frequency, followers_count) AS (
		SELECT a.id, count(*), ${presentedCountSql("a.followers_count")}
		FROM edges g CROSS JOIN accounts a ON a.id = g.x
		WHERE ${suggestionCandidateSql("a", "?1")}
		GROUP BY a.id)
SELECT x AS id FROM grouped
WHERE ${listedForSql("grouped.x", "?1", "?2")}
ORDER BY frequency DESC, followers_count ASC, x DESC
LIMIT ${SUGGESTIONS_KEPT}`;

// Within ANSWER_BYTES (RES-3).
export const suggestions = userReadOperation<SuggestionsInput, Account[] | Suggestion[]>(
  (db, { version, offset, limit, present }, _viewer, { accountId: viewerId, now }) => {
    if (offset >= SUGGESTIONS_KEPT || limit <= 0) {
      return [];
    }
    const ids = db
      .all<{ id: string }>(KEPT_SQL, viewerId, now)
      .slice(offset, offset + limit)
      .map((row) => row.id);
    if (version === 1) {
      return admitAccounts(db, ids, presentFor(present, viewerId), ARRAY_ANSWER_BYTES, true).items;
    }
    return admit(suggestionsOf(accountsOf(db, ids, presentFor(present, viewerId))), ARRAY_ANSWER_BYTES, true).items;
  },
);

function* suggestionsOf(accounts: Iterable<Account | undefined>): Generator<Suggestion | undefined> {
  for (const account of accounts) {
    yield account === undefined ? undefined : { source: "past_interactions", sources: ["friends_of_friends"], account };
  }
}

export const dismissSuggestion = userWriteOperation<{ target: string; now: number }, Record<string, never>>(
  (db, { target, now }, _viewer, { accountId: viewerId }) => {
    const id = resolveAccountId(db, target);
    if (id !== null) {
      db.run(
        `INSERT OR IGNORE INTO follow_recommendation_mutes (account_id, target_account_id, created_at)
				VALUES (?, ?, ?)`,
        viewerId,
        id,
        new Date(now).toISOString(),
      );
    }
    return {};
  },
);

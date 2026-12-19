import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";

import { normalizeTag } from "../src/core/stored";
import type { CoreStore } from "../src/db/core-store";

// The SQLite invariant oracle: what CoreStore's rows must say of one another whatever sequence of requests,
// activities, imports and collections led to them. Each invariant is a query for the rows that break it, so a
// failure names them. Counters are recounted from the rows they denormalize.

type Invariant = { holds: string; violations: string };

const DISTRIBUTABLE = "('public', 'unlisted')";

const localAccountCounter = (column: string, actual: string): Invariant => ({
  holds: `accounts.${column} of a local account equals ${actual}`,
  violations: `
    SELECT * FROM (
      SELECT a.id, a.username, a.${column} AS stored, (${actual}) AS actual FROM accounts a WHERE a.is_local = 1)
    WHERE stored <> actual`,
});

const statusCounter = (column: string, actual: string): Invariant => ({
  holds: `statuses.${column} equals ${actual}`,
  violations: `
    SELECT * FROM (SELECT s.id, s.uri, s.${column} AS stored, (${actual}) AS actual FROM statuses s)
    WHERE stored <> actual`,
});

const INVARIANTS: readonly Invariant[] = [
  localAccountCounter(
    "followers_count",
    "SELECT count(*) FROM follows f WHERE f.target_id = a.id AND f.state = 'accepted'",
  ),
  localAccountCounter(
    "following_count",
    "SELECT count(*) FROM follows f WHERE f.follower_id = a.id AND f.state = 'accepted'",
  ),
  localAccountCounter(
    "statuses_count",
    "SELECT count(*) FROM statuses p WHERE p.account_id = a.id AND p.is_local = 1 AND p.visibility <> 'direct'",
  ),
  statusCounter("favourites_count", "SELECT count(*) FROM favourites f WHERE f.status_id = s.id"),
  statusCounter("reblogs_count", "SELECT count(*) FROM statuses b WHERE b.reblog_of_id = s.id"),
  statusCounter(
    "replies_count",
    `SELECT count(*) FROM statuses r WHERE r.in_reply_to_id = s.id AND r.visibility IN ${DISTRIBUTABLE}`,
  ),
  statusCounter(
    "quotes_count",
    `SELECT count(*) FROM statuses q
     WHERE q.quote_id = s.id AND q.quote_state = 'accepted' AND q.reblog_of_id IS NULL
       AND q.visibility IN ${DISTRIBUTABLE}`,
  ),
  {
    holds: "a status has a url exactly when it is not a boost",
    violations: `
      SELECT id, uri, url, reblog_of_id FROM statuses
      WHERE (reblog_of_id IS NULL) <> (url IS NOT NULL AND url <> '')`,
  },
  {
    holds: "a boost carries no text, warning, poll, quote or media of its own and is never direct",
    violations: `
      SELECT id, uri FROM statuses s
      WHERE s.reblog_of_id IS NOT NULL
        AND (s.content_html <> '' OR s.spoiler_text <> '' OR s.poll_json IS NOT NULL OR s.quote_id IS NOT NULL
          OR s.visibility = 'direct' OR EXISTS (SELECT 1 FROM media_attachments m WHERE m.status_id = s.id))`,
  },
  {
    holds: "an accepted quote names the status it quotes",
    violations: "SELECT id, uri FROM statuses WHERE quote_id IS NULL AND quote_state = 'accepted'",
  },
  {
    holds: "a list's member is an account its owner follows",
    violations: `
      SELECT l.id AS list_id, l.account_id, m.value AS member_id FROM lists l, json_each(l.member_ids_json) m
      WHERE NOT EXISTS (
        SELECT 1 FROM follows f
        WHERE f.follower_id = l.account_id AND f.target_id = m.value AND f.state = 'accepted')`,
  },
  {
    holds: "an endorsed account is one its endorser follows",
    violations: `
      SELECT r.account_id, r.target_id FROM account_relations r
      WHERE r.endorsed = 1 AND NOT EXISTS (
        SELECT 1 FROM follows f
        WHERE f.follower_id = r.account_id AND f.target_id = r.target_id AND f.state = 'accepted')`,
  },
];

type Violation = { holds: string; rows: unknown[] };

const TAGGED = `
  SELECT s.id, s.uri, s.tags_json,
    (SELECT json_group_array(t.tag) FROM status_tags t WHERE t.status_id = s.id) AS indexed_json
  FROM statuses s
  WHERE s.tags_json <> '[]' OR EXISTS (SELECT 1 FROM status_tags t WHERE t.status_id = s.id)`;

type TaggedRow = { id: string; uri: string; tags_json: string; indexed_json: string };

// status_tags indexes each hashtag of tags_json under its normalized name, and nothing else.
function tagIndexViolations(sql: SqlStorage): Violation[] {
  const rows = sql
    .exec<TaggedRow>(TAGGED)
    .toArray()
    .flatMap(({ id, uri, tags_json, indexed_json }) => {
      const named = [...new Set((JSON.parse(tags_json) as { name: string }[]).map((tag) => normalizeTag(tag.name)))];
      const indexed = JSON.parse(indexed_json) as string[];
      const matches = JSON.stringify(named.toSorted()) === JSON.stringify(indexed.toSorted());
      return matches ? [] : [{ id, uri, named, indexed }];
    });
  return rows.length === 0 ? [] : [{ holds: "status_tags indexes exactly the hashtags of statuses.tags_json", rows }];
}

function violationsOf(sql: SqlStorage): Violation[] {
  const broken = INVARIANTS.flatMap(({ holds, violations }) => {
    const rows = sql.exec(violations).toArray();
    return rows.length === 0 ? [] : [{ holds, rows }];
  });
  return [...broken, ...tagIndexViolations(sql)];
}

export async function assertStoreInvariants(stub?: DurableObjectStub<CoreStore>): Promise<void> {
  const broken = await runInDurableObject(stub ?? env.STORE.getByName("store"), (_, state) =>
    violationsOf(state.storage.sql),
  );
  expect(
    broken,
    "CoreStore's rows contradict one another. Desirable state: every CoreStore mutation moves the counters and derived rows it affects inside the same transactionSync, so the rows above recount to what is stored.",
  ).toEqual([]);
}

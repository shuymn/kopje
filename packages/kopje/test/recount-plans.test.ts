import { runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";

import { Db } from "../src/db/sql";
import { recountStatus } from "../src/domain/statuses";
import { migratedStore } from "./helpers";
import { expectBeside, expectGrowth, PlanWitness, type Run, STATISTICS, type Statistics } from "./plan-witness";

// RES-7.

const TARGET = "800000000000000500";
const BELOW = "800000000000000100";
const ABOVE = "800000000000000900";

const WITNESS = new PlanWitness(
  {
    c5c0b8e647a58f86: {
      sql: `UPDATE statuses SET replies_count = (SELECT COUNT(*) FROM statuses r WHERE r.in_reply_to_id = ?1 AND r.visibility IN ('public', 'unlisted')), reblogs_count = (SELECT COUNT(*) FROM statuses r INDEXED BY statuses_reblog WHERE r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0), favourites_count = (SELECT COUNT(*) FROM favourites f WHERE f.status_id = ?1) WHERE id = ?1`,
      text: `UPDATE statuses SET (replies_count, reblogs_count, favourites_count, untrusted_reblogs_count, untrusted_favourites_count) = (SELECT c.replies, c.reblogs, c.favourites, CASE WHEN typeof(statuses.reblogs_count) <> 'integer' THEN statuses.untrusted_reblogs_count ELSE min(max(statuses.untrusted_reblogs_count + c.reblogs - statuses.reblogs_count, 0), 100000000) END, CASE WHEN typeof(statuses.favourites_count) <> 'integer' THEN statuses.untrusted_favourites_count ELSE min(max(statuses.untrusted_favourites_count + c.favourites - statuses.favourites_count, 0), 100000000) END FROM (SELECT (SELECT COUNT(*) FROM statuses r WHERE r.in_reply_to_id = ?1 AND r.visibility IN ('public', 'unlisted')) AS replies, (SELECT COUNT(*) FROM statuses r INDEXED BY statuses_reblog WHERE r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0) AS reblogs, (SELECT COUNT(*) FROM favourites f WHERE f.status_id = ?1) AS favourites) c) WHERE id = ?1`,
      writes: "SELECT id, replies_count, reblogs_count, favourites_count FROM statuses ORDER BY id",
    },
  },
  /^UPDATE statuses SET/,
  [],
);

// Assigning the untrusted counts fires their BEFORE UPDATE OF triggers (migration 0114_untrusted_counts), so SQLite
// reads the written row once more than main's statement.
const ROW_ALLOWANCES = {
  c5c0b8e647a58f86: {
    rows: 1,
    reason: "#1749: the untrusted counts' BEFORE UPDATE OF triggers make the write two-pass over its one row",
  },
};

const VISIBILITIES = ["public", "unlisted", "private", "direct", "limited"];

function build(sql: SqlStorage, own: number, others: number): void {
  const accounts = Math.max(own, others, 1);
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username, domain)
		SELECT CAST(700000000000000000 + i AS TEXT), 'https://remote.example/users/u' || i, 'u' || i, 'remote.example' FROM n`,
    accounts,
  );
  for (const [p, [id, n]] of (
    [
      [BELOW, others],
      [TARGET, own],
      [ABOVE, others],
    ] as const
  ).entries()) {
    sql.exec(
      `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, favourites_count,
				untrusted_favourites_count, untrusted_reblogs_count)
			VALUES (?1, 'https://remote.example/objects/' || ?1, '700000000000000000', 'public', '<p>hi</p>',
				'2026-10-11T12:00:00.000Z', 'many', 42, 7)`,
      id,
    );
    let next = 810000000000000000n + BigInt(p) * 1_000_000_000n;
    for (let i = 0; i < n; i++) {
      const account = String(700000000000000000n + BigInt(i));
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, in_reply_to_id, in_reply_to_uri, visibility, content, published_at)
				VALUES (?1, 'https://remote.example/objects/' || ?1, ?2, ?3, 'https://remote.example/objects/' || ?3, ?4,
					'<p>re</p>', '2026-10-11T12:00:00.000Z')`,
        String(next++),
        account,
        id,
        VISIBILITIES[i % VISIBILITIES.length]!,
      );
      sql.exec(
        `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at, withdrawn)
				VALUES (?1, 'https://remote.example/objects/' || ?1, ?2, ?3, 'public', '', '2026-10-11T12:00:00.000Z', ?4)`,
        String(next++),
        account,
        id,
        i % 2,
      );
      sql.exec("INSERT INTO favourites (account_id, status_id) VALUES (?, ?)", account, id);
    }
  }
}

const counted = (ids: readonly string[]) =>
  `SELECT ${ids
    .map(
      (id) => `(SELECT count(*) FROM statuses WHERE in_reply_to_id = '${id}')
			+ (SELECT count(*) FROM statuses WHERE reblog_of_id = '${id}')
			+ (SELECT count(*) FROM favourites WHERE status_id = '${id}')`,
    )
    .join(" + ")} AS n`;

type Case = { world: (n: number) => [own: number, others: number]; count: string; walks: number };

const FEW = 5;
const MANY = 60;

const CASES: Record<string, Case> = {
  "its own replies, boosts and favourites": { world: (n) => [n, 3], count: counted([TARGET]), walks: 2 },
  "other statuses' replies, boosts and favourites": {
    world: (n) => [3, n],
    count: counted([BELOW, ABOVE]),
    walks: 0,
  },
};

async function sides(statistics: Statistics, n: number, c: Case): Promise<Run> {
  const store = await migratedStore();
  return runInDurableObject(store, (_instance, state) => {
    build(state.storage.sql, ...c.world(n));
    return WITNESS.measure(state, {
      statistics,
      expected: ["c5c0b8e647a58f86"],
      populations: { grown: c.count },
      run: (sql) => recountStatus(new Db(sql), TARGET),
    });
  });
}

describe("main's recountStatus", () => {
  it("is main's audited statement", async () => {
    await WITNESS.expectAudited();
  });
});

describe("recountStatus beside main's (RES-7)", () => {
  it.each(STATISTICS.flatMap((statistics) => Object.keys(CASES).map((name) => [statistics, name] as const)))(
    "%s statistics: %s",
    async (statistics, name) => {
      const c = CASES[name]!;
      const few = await sides(statistics, FEW, c);
      const many = await sides(statistics, MANY, c);
      for (const run of [few, many]) {
        expectBeside(statistics, run, { singletonRows: true, rowAllowances: ROW_ALLOWANCES });
      }
      expectGrowth(few, many, {
        populations: ["grown"],
        perSide: { "*": { population: "grown", perRun: c.walks } },
      });
    },
    120_000,
  );
});

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { uriHostSql } from "../src/domain/audience";
import { search, type SearchRequest, type SearchType } from "../src/domain/search";
import { NOW } from "./app-helpers";
import { MAIN_URI_HOST } from "./domain-walk-reference";
import { migratedStore } from "./helpers";
import { HIGH, LOW, seedViewerBetween, VIEWER } from "./plan-accounts";
import { statementId } from "./plan-audit";
import { singletonStatistics } from "./plan-audit-store";
import { observedSql, type PlannedStatement, plannedSql } from "./read-helpers";
import { normalized } from "./sql-text";

// RES-7: the library windows pinned to the index each walks (src/domain/search.ts ORIGINALS, INTERACTIONS), each
// beside its baseline without the pins: the same rows, no more read, as the viewer's own key and its neighbours grow.

const PINNED = {
  own: " INDEXED BY statuses_account_originals",
  favourites: " INDEXED BY favourites_account_status",
  bookmarks: " INDEXED BY bookmarks_account_status",
  mentions: " INDEXED BY status_mentions_account",
  votes: " INDEXED BY poll_votes_account",
};

const FLOWS = {
  library: {
    main: "0caa6e709acaa2d3",
    pins: [PINNED.own, PINNED.favourites, PINNED.bookmarks, PINNED.mentions, PINNED.votes],
    request: { query: "needle", types: ["statuses"] as SearchType[] },
  },
  self: {
    main: "ed5877756c3ed399",
    pins: [PINNED.own],
    request: { query: "needle", types: ["statuses"] as SearchType[], accountId: VIEWER },
  },
  hashtags: {
    main: "127cfb017ba958c5",
    pins: [PINNED.own, PINNED.favourites, PINNED.bookmarks],
    request: { query: "nee", types: ["hashtags"] as SearchType[] },
  },
} satisfies Record<
  string,
  { main: string; pins: string[]; request: Pick<SearchRequest, "query" | "types" | "accountId"> }
>;
type Flow = keyof typeof FLOWS;

// main's statement read a user's domain block by the actor host's character cut, and its hashtag statement also kept
// the space its empty mention term left.
const BYTE_CUT = normalized(`rtrim(pda.domain, '.'), ${uriHostSql("pda.uri")}`);
const CHARACTER_CUT = normalized(`rtrim(pda.domain, '.'), ${MAIN_URI_HOST("pda.uri")}`);
const unpinned = (text: string, pins: readonly string[]) =>
  normalized(pins.reduce((sql, pin) => sql.replace(pin, ""), normalized(text)))
    .replaceAll(BYTE_CUT, CHARACTER_CUT)
    .replace("LIMIT ?4)), public(id)", "LIMIT ?4) ), public(id)");

type Shape = { own: number; library: number; others: number };
const BASE: Shape = { own: 40, library: 40, others: 40 };

let next = 100000000000000000n;
function status(sql: SqlStorage, account: string, text: string, extra: { reblogOf?: string; tag?: string } = {}) {
  const id = String(next++);
  sql.exec(
    `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, content, published_at, search_text)
		VALUES (?, ?, ?, ?, 'public', ?, '2026-10-12T00:00:00.000Z', ?)`,
    id,
    `https://kopje.test/ap/o/${id}`,
    account,
    extra.reblogOf ?? null,
    extra.reblogOf === undefined ? `<p>${text}</p>` : "",
    extra.reblogOf === undefined ? text : null,
  );
  if (extra.tag !== undefined) {
    sql.exec("INSERT INTO status_tags (status_id, name, public) VALUES (?, ?, 1)", id, extra.tag);
  }
  return id;
}

function vote(sql: SqlStorage, statusId: string, account: string, choices: number[]) {
  sql.exec(`INSERT INTO polls (status_id, options, tallies, multiple) VALUES (?, '["a","b"]', '[0,0]', 1)`, statusId);
  for (const choice of choices) {
    sql.exec("INSERT INTO poll_votes (poll_id, account_id, choice) VALUES (?, ?, ?)", statusId, account, choice);
  }
}

function shaped(sql: SqlStorage, shape: Shape) {
  next = 100000000000000000n;
  seedViewerBetween(sql);
  for (let i = 0; i < shape.own; i++) {
    status(sql, VIEWER, i % 5 === 0 ? `needle own ${i}` : `own ${i}`, { tag: `nee${i % 3}` });
  }
  for (let i = 0; i < shape.library; i++) {
    const target = status(sql, HIGH, i % 4 === 0 ? `needle\u0000nul ${i}` : `needle ${i}`, { tag: `nee${i % 4}` });
    // One status in several sources at once.
    if (i % 5 !== 1) {
      sql.exec("INSERT INTO favourites (account_id, status_id) VALUES (?, ?)", VIEWER, target);
    }
    if (i % 5 !== 2) {
      sql.exec("INSERT INTO bookmarks (account_id, status_id) VALUES (?, ?)", VIEWER, target);
    }
    if (i % 5 === 3) {
      status(sql, VIEWER, "", { reblogOf: target });
    }
    if (i % 5 === 4) {
      sql.exec("INSERT INTO status_mentions (status_id, account_id, silent) VALUES (?, ?, ?)", target, VIEWER, i % 2);
    }
    // A status the viewer voted in alone (two choices), and one the viewer is only silently addressed in.
    if (i % 5 === 0) {
      vote(sql, status(sql, HIGH, `needle voted ${i}`), VIEWER, [0, 1]);
      const addressed = status(sql, HIGH, `needle addressed ${i}`);
      sql.exec("INSERT INTO status_mentions (status_id, account_id, silent) VALUES (?, ?, 1)", addressed, VIEWER);
    }
  }
  for (let i = 0; i < shape.others; i++) {
    for (const [author, saver] of [
      [LOW, HIGH],
      [HIGH, LOW],
    ] as const) {
      const target = status(sql, author, `needle other ${i}`, { tag: `nee${i % 5}` });
      sql.exec("INSERT INTO favourites (account_id, status_id) VALUES (?, ?)", saver, target);
      sql.exec("INSERT INTO bookmarks (account_id, status_id) VALUES (?, ?)", saver, target);
      sql.exec("INSERT INTO status_mentions (status_id, account_id) VALUES (?, ?)", target, saver);
      status(sql, saver, "", { reblogOf: target });
      vote(sql, status(sql, author, `needle polled ${i}`), saver, [0]);
    }
  }
}

const POPULATIONS = Object.fromEntries(
  (
    [
      ["own", `= '${VIEWER}'`],
      ["sides", `IN ('${LOW}', '${HIGH}')`],
    ] as const
  ).map(([name, accounts]) => [
    name,
    `SELECT ${["statuses", "favourites", "bookmarks", "status_mentions", "poll_votes"]
      .map((table) => `(SELECT count(*) FROM ${table} WHERE account_id ${accounts})`)
      .join(" + ")} AS n`,
  ]),
);

type Side = { rows: unknown[]; read: number };
type Measured = { main: string; pins: string[]; mine: Side; base: Side; populations: Record<string, number> };

const STATEMENT = /^WITH (?:candidates|library)\(id\)/;

async function measured(statistics: "singleton" | "analyzed", flow: Flow, shape: Shape): Promise<Measured> {
  const store = await migratedStore();
  return runInDurableObject(store, (_instance, state) => {
    const sql = state.storage.sql;
    shaped(sql, shape);
    const populations = Object.fromEntries(
      Object.entries(POPULATIONS).map(([name, count]) => [name, sql.exec<{ n: number }>(count).one().n]),
    );
    if (statistics === "singleton") {
      singletonStatistics(sql);
    } else {
      sql.exec("ANALYZE");
    }
    const plans: PlannedStatement[] = [];
    let rows: unknown[] = [];
    const observed = observedSql(sql, (seen, query) => {
      if (STATEMENT.test(query)) {
        rows = [...seen];
      }
    });
    const result = search.run(
      plannedSql(observed, STATEMENT, plans),
      {
        credential: { tokenHash: "viewer", scope: "read:search", now: NOW },
        ...FLOWS[flow].request,
        limit: 40,
        offset: 0,
        following: false,
        localDomain: "kopje.test",
        present: { origin: "https://kopje.test" },
      },
      (fn) => state.storage.transactionSync(fn),
    );
    expect(result.status).toBe("ok");
    expect(plans).toHaveLength(1);
    const { query, params, rows: read } = plans[0]!;
    const main = unpinned(query, FLOWS[flow].pins);
    const cursor = sql.exec(main, ...params);
    const mainRows = cursor.toArray();
    const pins = FLOWS[flow].pins.filter((pin) => query.includes(pin));
    return { main, pins, mine: { rows, read }, base: { rows: mainRows, read: cursor.rowsRead }, populations };
  });
}

// Per row gained: each viewer window row and its status by key, the library's probes (at most six) and each status's
// tags; the neighbours reach only the hashtag search's public window, so the status searches read no more.
const GROWTHS: Record<string, { shape: Shape; population: string; walks: Record<Flow, number> }> = {
  "the viewer's library": {
    shape: { ...BASE, own: 400, library: 400 },
    population: "own",
    walks: { library: 10, self: 1, hashtags: 7 },
  },
  "the accounts on either side": {
    shape: { ...BASE, others: 400 },
    population: "sides",
    walks: { library: 0, self: 0, hashtags: 2 },
  },
};

describe("the library windows beside main's (RES-7)", () => {
  it.each(
    (["singleton", "analyzed"] as const).flatMap((statistics) =>
      (Object.keys(FLOWS) as Flow[]).flatMap((flow) =>
        Object.keys(GROWTHS).map((name) => [statistics, flow, name] as const),
      ),
    ),
  )(
    "%s statistics, %s: %s",
    async (statistics, flow, name) => {
      const growth = GROWTHS[name]!;
      const runs = [await measured(statistics, flow, BASE), await measured(statistics, flow, growth.shape)];
      const [before, after] = runs as [Measured, Measured];
      const gained = after.populations[growth.population]! - before.populations[growth.population]!;
      expect(gained).toBeGreaterThan(0);
      for (const run of runs) {
        expect(run.pins).toEqual(FLOWS[flow].pins);
        expect(await statementId(run.main)).toBe(FLOWS[flow].main);
        expect(run.mine.rows.length).toBeGreaterThan(0);
        expect(run.mine.rows).toEqual(run.base.rows);
        expect(run.mine.read).toBeLessThanOrEqual(run.base.read);
      }
      const grew = after.mine.read - before.mine.read;
      expect(grew).toBeGreaterThanOrEqual(0);
      expect(grew).toBeLessThanOrEqual(growth.walks[flow] * gained);
    },
    300_000,
  );
});

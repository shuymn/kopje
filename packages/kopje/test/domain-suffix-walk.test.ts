import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import {
  anchorSql,
  hostCoveredSql,
  hostMediaRejectedSql,
  literalDotsSql,
  MAX_BLOCK_LABELS,
  presentedMediaRejectedSql,
  uriHostSql,
} from "../src/domain/audience";
import { actorDomainBlocked } from "../src/domain/instance-domain-blocks";
import { DNS_NAME_UTF8_BYTES } from "../src/platform/domain-name";
import {
  blockSetsArbitrary,
  checkKey,
  fromHex,
  grouped,
  keyArbitrary,
  type KeySeen,
  literalRows,
  MAIN_URI_HOST,
  mainWalkRowsSql,
  rowsOf,
  tally,
  toHex,
  uriArbitrary,
  uriHostOf,
  walkRowsSql,
  walkStatements,
  type WalkRow,
} from "./domain-walk-reference";
import { migratedStore } from "./helpers";

// The suffix walk of a domain block's rule (audience.ts ruledSql), through hostCoveredSql. No stored bound limits an
// account's domain or its actor id's host: a key past DNS_NAME_UTF8_BYTES bytes is never walked and is covered, and a
// key within them is walked from its longest literal-dot suffix a block can name (the key, or its last
// MAX_BLOCK_LABELS labels), so its walk is at most MAX_BLOCK_LABELS - 1 rows whatever its length or bytes (R-exact,
// docs/visibility.md "The label bound"; test/domain-walk-reference.ts holds the rule over bytes).

// The walk as main had it, unanchored and by characters: the reference the anchored one agrees with on every key of
// valid UTF-8 within the bound.
const walkedSql = (rule: string, key = "?1") => `EXISTS (WITH RECURSIVE pk(d) AS (SELECT ${key}),
	ps(d, dots) AS (SELECT d, length(d) - length(replace(d, '.', '')) FROM pk
		UNION ALL SELECT substr(d, instr(d, '.') + 1), dots - 1 FROM ps WHERE dots > 1
			AND NOT EXISTS (SELECT 1 FROM main.instance_domain_blocks pn WHERE ps.dots BETWEEN 1 AND ${MAX_BLOCK_LABELS - 1}
				AND pn.domain = ps.d))
	SELECT 1 FROM ps CROSS JOIN main.instance_domain_blocks pr ON pr.domain = ps.d
	WHERE ps.dots BETWEEN 1 AND ${MAX_BLOCK_LABELS - 1} AND ${rule})`;
const WALKED = walkedSql("pr.severity = 'suspend'");
const WALKED_MEDIA = walkedSql("pr.reject_media = 1");
// The same walk of a stored domain, as the presenters key it.
const WALKED_STORED_MEDIA = walkedSql("pr.reject_media = 1", "rtrim(?1, '.')");

const BOUNDED = hostCoveredSql("?1");
const BOUNDED_MEDIA = hostMediaRejectedSql("?1");
// The presenters' verdict over an account row whose stored domain is the key.
const PRESENTED_MEDIA = `(SELECT ${presentedMediaRejectedSql("pa")} FROM (SELECT ?1 AS domain) pa)`;

const bytes = (key: string) => new TextEncoder().encode(key).byteLength;

// A fixed MAX_BLOCK_LABELS-label tail, blocked, and one under no block.
const BLOCKED_TAIL = "a.b.c.d.e.f.blocked.example";
const FREE_TAIL = "a.b.c.d.e.f.free.example";

// A key of `labels` labels: single-letter labels in front of `tail`.
const keyOf = (labels: number, tail: string) =>
  [...Array.from({ length: labels - tail.split(".").length }, () => "z"), tail].join(".");

// Non-ASCII keys at the bound and one byte past it (é is two bytes in UTF-8).
const AT_BOUND = `${"é".repeat((DNS_NAME_UTF8_BYTES - ".example".length) / 2)}.example`;
const PAST_BOUND = `a${AT_BOUND}`;
// A valid IDN in U-label form past 253 bytes: 314 bytes, 182 octets as A-labels.
const IDN = [...Array.from({ length: 3 }, () => "é".repeat(50)), "example", "org"].join(".");

async function blockedStore() {
  const store = await migratedStore();
  await runInDurableObject(store, (_instance, state) => {
    for (const domain of [BLOCKED_TAIL, "other.example"]) {
      state.storage.sql.exec(
        `INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at) VALUES (?, 'suspend', '', '')`,
        domain,
      );
    }
  });
  return store;
}

describe("a domain block's suffix walk", () => {
  // C5: a walk reads at most MAX_BLOCK_LABELS - 1 rows, its key's row besides, and the stopping block's two seeks.
  // Inputs at their worst: suspend blocks present and a key under none (the walk goes to its end), keys of more labels
  // than a block can have, of the most dots within the bound (a key of empty labels), and of long labels.
  it("reads the same rows for every key of MAX_BLOCK_LABELS labels or more, and none past the bound", async () => {
    const store = await blockedStore();
    const read = (key: string) =>
      runInDurableObject(store, (_instance, state) => {
        const cursor = state.storage.sql.exec<{ covered: number }>(`SELECT ${BOUNDED} AS covered`, key);
        return { covered: cursor.one().covered, rows: cursor.rowsRead };
      });
    // The key's row (pk) and one walk row a suffix of 1 to MAX_BLOCK_LABELS - 1 dots.
    const most = 1 + (MAX_BLOCK_LABELS - 1);
    const long = [
      keyOf(MAX_BLOCK_LABELS, FREE_TAIL),
      keyOf(MAX_BLOCK_LABELS + 1, FREE_TAIL),
      keyOf(40, FREE_TAIL),
      keyOf(126, FREE_TAIL),
      `${"z.".repeat(505)}fe`,
      ".".repeat(DNS_NAME_UTF8_BYTES),
      `${"x".repeat(DNS_NAME_UTF8_BYTES - FREE_TAIL.length - 3)}.z.${FREE_TAIL}`,
    ];
    const reads = [];
    for (const key of long) {
      reads.push(await read(key));
    }
    expect(long.map(bytes).every((n) => n <= DNS_NAME_UTF8_BYTES)).toBe(true);
    expect(reads.map((r) => r.rows)).toEqual(long.map(() => most));
    expect(reads.map((r) => r.covered)).toEqual(long.map(() => 0));
    // Fewer labels read fewer: a row for each suffix of one dot or more, the key itself at least.
    const short = [await read("localhost"), await read("b.example"), await read("a.b.example")];
    expect(short.map((r) => r.rows)).toEqual([2, 2, 3]);
    // Under the blocked tail, the walk stops at it however long the prefix, within the walk and the block's two seeks.
    const blocked = [await read(keyOf(20, BLOCKED_TAIL)), await read(keyOf(120, BLOCKED_TAIL))];
    expect(blocked.map((r) => r.covered)).toEqual([1, 1]);
    expect(blocked[1]!.rows).toBe(blocked[0]!.rows);
    expect(blocked[0]!.rows).toBeLessThanOrEqual(most + 2);
    // Past the bound: covered, and no more rows than a one-label key's walk.
    const past = await read(".".repeat(DNS_NAME_UTF8_BYTES + 1));
    expect(past.covered).toBe(1);
    expect(past.rows).toBeLessThanOrEqual(short[0]!.rows);
  }, 60_000);

  // C5: the walk stops at the nearest block, and a match only at the last suffix reads the whole walk.
  it("stops at the nearest block, and reads the whole walk to a match at its last suffix", async () => {
    const store = await migratedStore();
    const result = await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
				VALUES ('c.parent.example', 'noop', '', ''), ('parent.example', 'suspend', '', ''),
					('other.example', 'suspend', '', '')`);
      const read = (key: string) => {
        const cursor = sql.exec<{ covered: number }>(`SELECT ${BOUNDED} AS covered`, key);
        return { covered: cursor.one().covered, rows: cursor.rowsRead };
      };
      return {
        exempt: read(keyOf(40, "c.parent.example")),
        last: read(keyOf(40, "parent.example")),
        unblocked: read(keyOf(40, "free.example")),
      };
    });
    // The noop on the three-label suffix is reached after MAX_BLOCK_LABELS - 2 rows, and exempts the key.
    expect(result.exempt).toEqual({ covered: 0, rows: 1 + (MAX_BLOCK_LABELS - 2) + 2 });
    // The suspend on the two-label suffix is the walk's last row; a match that satisfies the rule ends the EXISTS there.
    expect(result.last.covered).toBe(1);
    expect(result.last.rows).toBeLessThanOrEqual(1 + (MAX_BLOCK_LABELS - 1) + 2);
    expect(result.unblocked).toEqual({ covered: 0, rows: 1 + (MAX_BLOCK_LABELS - 1) });
  });

  // The gate (inbox.ts receive's actorDomainBlocked) on adversarial actors, by their host and as stored accounts:
  // each answer within PATH_MS. Past the bound it is covered unwalked; at it, the walk of 506 labels.
  const PATH_MS = 250;
  it.each([
    ["at the bound, of one-letter labels", `${"z.".repeat(505)}fe`, false],
    [
      "of 64 KiB, two long labels around fifteen short ones",
      `${"a".repeat(32_768)}${".x".repeat(15)}.${"b".repeat(32_768)}`,
      true,
    ],
    ["of 1 MiB of one-letter labels", `${"z.".repeat(524_287)}fe`, true],
  ])(
    "answers the gate on a host %s quickly",
    async (_name, host, covered) => {
      const store = await migratedStore();
      const uri = `https://${host}/users/u`;
      const answers = await runInDurableObject(store, (_instance, state) => {
        state.storage.sql.exec(`INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
				VALUES ('other.example', 'suspend', '', '')`);
        state.storage.sql.exec(
          `INSERT INTO accounts (id, uri, username, domain) VALUES ('800000000000000001', ?, 'u', ?)`,
          uri,
          host,
        );
        const db = new Db(state.storage.sql);
        const started = performance.now();
        const blocked = actorDomainBlocked(db, uri);
        return { blocked, ms: performance.now() - started };
      });
      expect(bytes(host) > DNS_NAME_UTF8_BYTES).toBe(covered);
      expect(answers.blocked).toBe(covered);
      expect(answers.ms).toBeLessThan(PATH_MS);
    },
    60_000,
  );

  // Keys at the bound by octets: one at it walks as it stood, one byte past it is covered, both non-ASCII; and a valid
  // IDN in U-label form past 253 bytes is walked, so a block on its A-label form neither covers it nor rejects its
  // media, as before the bound.
  it("walks a key at the bound and covers one past it", async () => {
    const store = await migratedStore();
    const result = await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      const aLabels = new URL(`https://${IDN}/`).hostname;
      sql.exec(
        `INSERT INTO instance_domain_blocks (domain, severity, reject_media, created_at, updated_at)
				VALUES (?, 'noop', 1, '', ''), ('blocked.test', 'suspend', 0, '', '')`,
        aLabels,
      );
      const one = (query: string, key: string) => sql.exec<{ c: number }>(`SELECT ${query} AS c`, key).one().c;
      const octets = (key: string) => sql.exec<{ n: number }>("SELECT length(CAST(? AS BLOB)) AS n", key).one().n;
      return {
        octets: [octets(AT_BOUND), octets(PAST_BOUND), octets(IDN), aLabels.length],
        at: [one(BOUNDED, AT_BOUND), one(WALKED, AT_BOUND)],
        past: one(BOUNDED, PAST_BOUND),
        idn: [one(BOUNDED, IDN), one(WALKED, IDN), one(BOUNDED_MEDIA, IDN), one(WALKED_MEDIA, IDN)],
      };
    });
    expect(result.octets).toEqual([DNS_NAME_UTF8_BYTES, DNS_NAME_UTF8_BYTES + 1, 314, 182]);
    expect(result.at).toEqual([0, 0]);
    expect(result.past).toBe(1);
    expect(result.idn).toEqual([0, 0, 0, 0]);
  });

  // #1560, MEDIA-7: a key past the bound has its media rejected by the cache's rule (mediaRejectedSql) and shown by the
  // presenters' verdict (presentedMediaRejectedSql), with or without a block with reject_media, so neither answer
  // depends on an unrelated block. The keys: AT_BOUND itself; one of 1,014 bytes under it; and AT_BOUND with a trailing
  // dot, 1,013 bytes as the cache's host and 1,012 after the presenters' rtrim of a stored domain. The first phase has
  // only an unrelated noop block, so the rule's guard takes its ELSE branch; the second has a reject_media block of
  // AT_BOUND.
  it("rejects a key past the bound in the cache and not in the presenters, with or without a flagged block", async () => {
    const store = await migratedStore();
    const keys = [AT_BOUND, `z.${AT_BOUND}`, `${AT_BOUND}.`];
    const phases = await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
				VALUES ('other.example', 'noop', '', '')`);
      const one = (query: string, key: string) => sql.exec<{ c: number }>(`SELECT ${query} AS c`, key).one().c;
      const answers = () => keys.map((key) => [one(BOUNDED_MEDIA, key), one(PRESENTED_MEDIA, key)]);
      const without = answers();
      sql.exec(
        `INSERT INTO instance_domain_blocks (domain, severity, reject_media, created_at, updated_at)
				VALUES (?, 'noop', 1, '', '')`,
        AT_BOUND,
      );
      return { bytes: keys.map(bytes), phases: [without, answers()] };
    });
    expect(phases.bytes).toEqual([DNS_NAME_UTF8_BYTES, DNS_NAME_UTF8_BYTES + 2, DNS_NAME_UTF8_BYTES + 1]);
    expect(phases.phases).toEqual([
      [
        [0, 0],
        [1, 0],
        [1, 0],
      ],
      [
        [1, 1],
        [1, 0],
        [1, 1],
      ],
    ]);
  });

  // P2: on keys of valid UTF-8 the anchored walk finds the rule main's walk finds: keys of 1 to 40 labels, most of them
  // longer than a block can be, with empty labels, non-ASCII ones, quotes, backslashes, NUL, other controls and lone
  // surrogates (bound as ED A0 80), under blocks on the suffixes main's walk seeks (read from its rows as bytes),
  // suspend or noop, with or without reject_media; and a key past the bound is covered.
  it("finds the rule main's walk finds on valid UTF-8", async () => {
    const store = await migratedStore();
    const label = fc.constantFrom(
      "a",
      "b",
      "xn--d",
      "é",
      "日本",
      "~",
      "A",
      '"',
      "\\",
      "",
      "a-b",
      "0",
      "\0",
      "a\0b",
      "\x01",
      "\t",
      "\x7f",
      "\ud800",
    );
    const labels = fc.oneof(
      fc.array(label, { minLength: 1, maxLength: MAX_BLOCK_LABELS }),
      fc.array(label, { minLength: MAX_BLOCK_LABELS + 1, maxLength: 40 }),
      fc.array(label, { minLength: MAX_BLOCK_LABELS + 1, maxLength: 40 }),
    );
    await fc.assert(
      fc.asyncProperty(
        labels,
        fc.array(fc.tuple(fc.nat(), fc.boolean(), fc.boolean()), { maxLength: 4 }),
        async (parts, picks) => {
          const key = parts.join(".");
          const result = await runInDurableObject(store, (_instance, state) => {
            const sql = state.storage.sql;
            sql.exec("DELETE FROM instance_domain_blocks");
            const sought = rowsOf(sql.exec<RowOf>(mainWalkRowsSql("?1", BOUND), key).toArray()).filter(
              (row) => row.dots >= 1 && row.dots < MAX_BLOCK_LABELS,
            );
            for (const [pick, suspend, rejectMedia] of sought.length === 0 ? [] : picks) {
              sql.exec(
                `INSERT OR IGNORE INTO instance_domain_blocks (domain, severity, reject_media, created_at, updated_at)
								VALUES (CAST(unhex(?) AS TEXT), ?, ?, '', '')`,
                sought[pick % sought.length]!.hex,
                suspend ? "suspend" : "noop",
                rejectMedia ? 1 : 0,
              );
            }
            const one = (query: string) => sql.exec<{ c: number }>(`SELECT ${query} AS c`, key).one().c;
            return {
              blocks: sql.exec<{ n: number }>("SELECT count(*) AS n FROM instance_domain_blocks").one().n,
              bounded: one(BOUNDED),
              walked: one(WALKED),
              media: [one(BOUNDED_MEDIA), one(WALKED_MEDIA), one(PRESENTED_MEDIA), one(WALKED_STORED_MEDIA)],
            };
          });
          const within = bytes(key) <= DNS_NAME_UTF8_BYTES;
          expect(result.bounded, JSON.stringify(key)).toBe(within ? result.walked : 1);
          // The guarded reject_media rule (audience.ts mediaRejectedSql) answers as the walk; the presenters' verdict
          // too, as 0 past the bound.
          const [media, walkedMedia, presented, walkedStored] = result.media;
          expect(media, JSON.stringify(key)).toBe(within ? walkedMedia : 1);
          expect(presented, JSON.stringify(key)).toBe(
            bytes(key.replace(/\.+$/, "")) <= DNS_NAME_UTF8_BYTES ? walkedStored : 0,
          );
          seenBlocks += result.blocks;
        },
      ),
      { numRuns: 400 },
    );
    // The property placed blocks on the suffixes it judges.
    expect(seenBlocks).toBeGreaterThan(0);
  }, 120_000);
});

type RowOf = { h: string; n: number; dots: number };
const BOUND = { labels: MAX_BLOCK_LABELS, bytes: DNS_NAME_UTF8_BYTES };
let seenBlocks = 0;
const hexOf = (key: string) => toHex(new TextEncoder().encode(key));
const asText = (key: string) => [...new TextEncoder().encode(key)];

// The walk's rows of the key ?1 (a JS string), and its coverage, under `blocks` (domain, severity, reject_media).
function walkOf(state: DurableObjectState, key: string | Uint8Array, blocks: [string, string, number][] = []) {
  const sql = state.storage.sql;
  sql.exec("DELETE FROM instance_domain_blocks");
  for (const [domain, severity, rejectMedia] of blocks) {
    sql.exec(
      `INSERT INTO instance_domain_blocks (domain, severity, reject_media, created_at, updated_at)
				VALUES (CAST(unhex(?) AS TEXT), ?, ?, '', '')`,
      hexOf(domain),
      severity,
      rejectMedia,
    );
  }
  const statements = walkStatements({ hostCoveredSql, hostMediaRejectedSql, presentedMediaRejectedSql });
  const hex = typeof key === "string" ? hexOf(key) : toHex(key);
  const answer = (statement: string) => sql.exec<{ c: number }>(statement, hex).one().c;
  return {
    rows: rowsOf(sql.exec<RowOf>(statements.rows, hex).toArray()),
    answers: [answer(statements.covered), answer(statements.cached), answer(statements.presented)],
  };
}

const row = (key: string | number[], dots: number): WalkRow => ({
  hex: toHex(Uint8Array.from(typeof key === "string" ? asText(key) : key)),
  dots,
});

describe("the anchored walk's rows", () => {
  // C1, C2: a key of more than MAX_BLOCK_LABELS - 1 dots starts at its last MAX_BLOCK_LABELS labels; one of fewer at
  // itself, bytes after a NUL included. Each block on one of the rows decides the key, and no other does.
  it("starts at the key's last MAX_BLOCK_LABELS labels, or at the key itself", async () => {
    const store = await migratedStore();
    const nine = "z.a.b.c.d.e.f.g.h";
    const longNine = `${"x".repeat(DNS_NAME_UTF8_BYTES - "a.b.c.d.e.f.g.h".length - 1)}.a.b.c.d.e.f.g.h`;
    const nul = "a.b.c.d.e.f.g.h\0x";
    const result = await runInDurableObject(store, (_instance, state) => ({
      nine: walkOf(state, nine).rows[0],
      longNine: walkOf(state, longNine).rows[0],
      seven: walkOf(state, "b.c.d.e.f.g.h").rows,
      eight: walkOf(state, "a.b.c.d.e.f.g.h").rows[0],
      nul: walkOf(state, nul).rows,
      eightBlocked: walkOf(state, "a.b.c.d.e.f.g.h", [["a.b.c.d.e.f.g.h", "suspend", 0]]).answers[0],
      nineBlocked: walkOf(state, nine, [["a.b.c.d.e.f.g.h", "suspend", 0]]).answers[0],
      nulBlocked: walkOf(state, nul, [["a.b.c.d.e.f.g.h", "suspend", 0]]).answers[0],
      // Every row of the nine-label key, a block on each in turn.
      byRow: literalRows(new TextEncoder().encode(nine), BOUND).map(
        (r) => walkOf(state, nine, [[new TextDecoder().decode(fromHex(r.hex!)), "suspend", 0]]).answers[0],
      ),
      unrelated: walkOf(state, nine, [["z.a.b.c.d.e.f.g", "suspend", 0]]).answers[0],
    }));
    expect(bytes(longNine)).toBe(DNS_NAME_UTF8_BYTES);
    expect(result.nine).toEqual(row("a.b.c.d.e.f.g.h", MAX_BLOCK_LABELS - 1));
    expect(result.longNine).toEqual(row("a.b.c.d.e.f.g.h", MAX_BLOCK_LABELS - 1));
    expect(result.seven).toEqual([
      row("b.c.d.e.f.g.h", 6),
      row("c.d.e.f.g.h", 5),
      row("d.e.f.g.h", 4),
      row("e.f.g.h", 3),
      row("f.g.h", 2),
      row("g.h", 1),
    ]);
    expect(result.eight).toEqual(row("a.b.c.d.e.f.g.h", MAX_BLOCK_LABELS - 1));
    // The whole key, its bytes after the NUL included, then the suffixes of the bytes before it.
    expect(result.nul[0]).toEqual(row(nul, MAX_BLOCK_LABELS - 1));
    expect(result.nul[1]).toEqual(row("b.c.d.e.f.g.h", 6));
    expect([result.eightBlocked, result.nineBlocked, result.nulBlocked]).toEqual([1, 1, 0]);
    expect(result.byRow).toEqual(Array.from({ length: MAX_BLOCK_LABELS - 1 }, () => 1));
    expect(result.unrelated).toBe(0);
  });

  // C3: a key with a NUL is anchored by the bytes before it; at DNS_NAME_UTF8_BYTES a nine-label key is anchored, and
  // one byte more is unwalked and covered. C11 (M3): a key of no dot is one row of itself, which is not sought.
  it("anchors the bytes before a NUL, at the bound, and keeps a dotless key as its one row", async () => {
    const store = await migratedStore();
    const nul = "c.aaaa.b.c.d.e.f.g.h\0x.y";
    const at = `${"x".repeat(DNS_NAME_UTF8_BYTES - "a.b.c.d.e.f.g.h".length - 1)}.a.b.c.d.e.f.g.h`;
    const result = await runInDurableObject(store, (_instance, state) => ({
      nul: walkOf(state, nul, [["aaaa.b.c.d.e.f.g.h", "suspend", 0]]),
      at: walkOf(state, at, [["other.example", "suspend", 0]]),
      past: walkOf(state, `x${at}`, [["other.example", "suspend", 0]]),
      dotless: ["", "\0.a", "localhost"].map((key) => walkOf(state, key, [["a.b", "suspend", 0]])),
    }));
    expect(result.nul.rows[0]).toEqual(row("aaaa.b.c.d.e.f.g.h", MAX_BLOCK_LABELS - 1));
    expect(result.nul.answers[0]).toBe(1);
    expect(result.at.rows).toHaveLength(MAX_BLOCK_LABELS - 1);
    expect(result.at.answers[0]).toBe(0);
    expect(result.past.rows).toEqual([{ hex: null, dots: -1 }]);
    expect(result.past.answers[0]).toBe(1);
    expect(result.dotless.map((walk) => walk.rows)).toEqual(
      [row("", 0), row("\0.a", 0), row("localhost", 0)].map((r) => [r]),
    );
    expect(result.dotless.map((walk) => walk.answers[0])).toEqual([0, 0, 0]);
  });
});

describe("the walk over a key's bytes", () => {
  // C11, P7: on keys of any bytes (valid UTF-8, lead bytes with continuation bytes, stray continuation runs, NUL,
  // controls, dot-heavy bytes, keys near DNS_NAME_UTF8_BYTES) the walk's rows are the key's literal suffixes and each
  // rule answers as the reference over its bytes (test/domain-walk-reference.ts), under block sets drawn from the
  // reference rows, main's rows, the key, its bytes before a NUL and their tails. The same property runs on Node
  // (test-node/domain-walk-exactness.test.ts) and on the previous runtime (test/main-runtime/).
  it("walks the literal suffixes of any key's bytes and answers their rule", async () => {
    const store = await migratedStore();
    const statements = walkStatements({ hostCoveredSql, hostMediaRejectedSql, presentedMediaRejectedSql });
    const seen: KeySeen[] = [];
    await fc.assert(
      fc.asyncProperty(keyArbitrary(BOUND), fc.gen(), async (key, gen) => {
        const result = await runInDurableObject(store, (_instance, state) =>
          checkKey(
            { all: (sql, ...params) => state.storage.sql.exec(sql, ...params).toArray() },
            statements,
            key,
            (mainRows) => gen(blockSetsArbitrary, key, mainRows, BOUND),
            BOUND,
          ),
        );
        if ("mismatch" in result) {
          expect.fail(result.mismatch);
        }
        seen.push(result);
      }),
      { numRuns: 300 },
    );
    const counts = tally(seen, BOUND);
    console.log(JSON.stringify({ event: "domain_walk_exactness", runtime: "workerd", ...counts }));
    expect(counts.ungroupedAnchored).toBeGreaterThan(0);
    expect(counts.past).toBeGreaterThan(0);
    expect(counts.matched).toBeGreaterThan(0);
  }, 120_000);

  // Keys with a stray continuation run, whose characters SQLite counts differently from their bytes: a suspend block
  // with reject_media on their eight-label tail covers each and rejects its media in the cache and the presenters
  // (main missed the first), and with no block none is.
  it("judges keys with stray continuation bytes by their literal suffixes", async () => {
    const store = await migratedStore();
    const tail = asText("a.b.c.d.e.f.g.h");
    const keys = [
      [0xc2, 0x2e, 0x80, 0x2e, ...tail],
      [0x80, 0x80, 0x2e, ...tail],
      [0x80, 0x2e, ...tail],
    ].map((k) => Uint8Array.from(k));
    const result = await runInDurableObject(store, (_instance, state) => ({
      blocked: keys.map((key) => walkOf(state, key, [["a.b.c.d.e.f.g.h", "suspend", 1]]).answers),
      free: keys.map((key) => walkOf(state, key).answers),
      base: walkOf(state, keys[2]!).rows[0],
      short: walkOf(state, Uint8Array.from([0xc2, 0x2e, 0x80, 0x2e, 0x62, 0x2e, 0x63]), [["b.c", "suspend", 0]]),
      long: walkOf(state, Uint8Array.from([0x80, 0x80, ...Array.from({ length: 20 }, () => [0x2e, 0x61]).flat()])).rows,
    }));
    expect(result.blocked).toEqual([
      [1, 1, 1],
      [1, 1, 1],
      [1, 1, 1],
    ]);
    expect(result.free).toEqual([
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(result.base).toEqual(row("a.b.c.d.e.f.g.h", MAX_BLOCK_LABELS - 1));
    // Three dots (main counts four, the stray byte fused with the lead byte before the dot it follows).
    expect(result.short.rows).toEqual([
      row([0xc2, 0x2e, 0x80, 0x2e, 0x62, 0x2e, 0x63], 3),
      row([0x80, 0x2e, 0x62, 0x2e, 0x63], 2),
      row("b.c", 1),
    ]);
    expect(result.short.answers[0]).toBe(1);
    expect(result.long).toEqual(
      Array.from({ length: MAX_BLOCK_LABELS - 1 }, (_, k) =>
        row(`a${".a".repeat(MAX_BLOCK_LABELS - 1 - k)}`, MAX_BLOCK_LABELS - 1 - k),
      ),
    );
  });
});

describe("the walk's guarded terms", () => {
  // C4: the anchor runs only on a key within DNS_NAME_UTF8_BYTES of more than MAX_BLOCK_LABELS - 1 dots, and the dot
  // count only within the bound: each replaced by a term that throws (json of a malformed text), a key past the bound
  // still answers covered, a key of seven dots still answers under the throwing anchor, and the keys that reach each
  // term throw.
  it("counts no dot and computes no anchor past the bound, and no anchor on a key of fewer dots", async () => {
    const store = await migratedStore();
    const throwing = "json('x')";
    const anchor = anchorSql("d");
    const dots = literalDotsSql("d");
    const anchorless = BOUNDED.replaceAll(anchor, throwing);
    const dotless = BOUNDED.replaceAll(dots, throwing);
    expect(BOUNDED.split(anchor)).toHaveLength(2);
    expect(BOUNDED.split(dots)).toHaveLength(3);
    const past = ".".repeat(DNS_NAME_UTF8_BYTES + 1);
    const result = await runInDurableObject(store, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
				VALUES ('other.example', 'suspend', '', '')`);
      const run = (query: string, key: string) => {
        try {
          return sql.exec<{ c: number }>(`SELECT ${query} AS c`, key).one().c;
        } catch (error) {
          return String(error).includes("malformed JSON") ? "threw" : String(error);
        }
      };
      return {
        anchorless: [run(anchorless, past), run(anchorless, "b.c.d.e.f.g.h"), run(anchorless, "z.a.b.c.d.e.f.g.h")],
        pastRows: rowsOf(sql.exec<RowOf>(walkRowsSql(anchorless), past).toArray()),
        dotless: [run(dotless, past), run(dotless, "g.h")],
      };
    });
    expect(result.anchorless).toEqual([1, 0, "threw"]);
    expect(result.pastRows).toEqual([{ hex: null, dots: -1 }]);
    expect(result.dotless).toEqual([1, "threw"]);
  });
});

describe("the actor host the walk keys an account by", () => {
  // M1: uriHostSql finds the delimiters of an actor id by bytes, so a restored id with a stray continuation run keeps
  // its whole host; on valid UTF-8 it is main's host, byte for byte.
  it("reads an actor id's host by its bytes, as main did on valid UTF-8", async () => {
    const store = await migratedStore();
    const uri = "CAST(unhex(?1) AS TEXT)";
    const statement = `SELECT hex(${uriHostSql(uri)}) AS host, hex(${MAIN_URI_HOST(uri)}) AS main,
			hex(substr(${uri}, 3)) AS third`;
    const ids = [
      Uint8Array.from([...asText("https://"), 0xc2, 0x2e, 0x80, 0x2e, ...asText("a.b.c.d.e.f.g.hhh/u")]),
      ...fc.sample(uriArbitrary(BOUND), { numRuns: 2_000, seed: 1875 }),
    ];
    const rows = await runInDurableObject(store, (_instance, state) =>
      ids.map((bytes) =>
        state.storage.sql.exec<{ host: string; main: string; third: string }>(statement, toHex(bytes)).one(),
      ),
    );
    // The amendment's witness: main's cut lost the host's last two letters.
    expect(rows[0]!.host).toBe(toHex(Uint8Array.from([0xc2, 0x2e, 0x80, 0x2e, ...asText("a.b.c.d.e.f.g.hhh")])));
    expect(rows[0]!.main).toBe(toHex(Uint8Array.from([0xc2, 0x2e, 0x80, 0x2e, ...asText("a.b.c.d.e.f.g.h")])));
    let valid = 0;
    ids.forEach((bytes, n) => {
      const row = rows[n]!;
      expect(row.host, toHex(bytes)).toBe(toHex(uriHostOf(bytes, fromHex(row.third))));
      if (grouped(bytes)) {
        expect(row.host, toHex(bytes)).toBe(row.main);
        valid++;
      }
    });
    expect(valid).toBeGreaterThan(0);
    expect(valid).toBeLessThan(ids.length);
  });
});

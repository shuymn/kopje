import { describe, expect, it } from "vitest";

import { ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT } from "../src/domain/accounts";
import { seedAccount, sql } from "./api-helpers";
import { mastodonActor, serveWebFinger } from "./inbox-helpers";
import { ALICE, setup, type Setup } from "./inbox-status-helpers";
import { DANGLING, moveTo, purge, SHOWN_TARGETS, targetOf, UNSHOWN_TARGETS } from "./moved-lists";

// Account search's own results leave out an account that has moved (Account::Search's moved_to_account_id IS NULL,
// app/models/concerns/account/search.rb:61,84,102 in Mastodon v4.7.5), read as the presenter reads a move
// (accountSearchListedSql: a stored target movedTargetShownSql shows), unless the query is its exact address, as
// parseAddress reads one (AccountSearchService#exact_match). Search resolution (resolve=true, a URL) answers a moved
// account (findableBySql, R14). Both forms: GET /api/v1/accounts/search and GET /api/v2/search?type=accounts.

type Found = { id: string; acct: string };

// The accts each form answers, which must agree, for the query `q` and the extra parameters.
async function both(t: Setup, q: string, extra = ""): Promise<string[]> {
  const query = `q=${encodeURIComponent(q)}${extra}`;
  const v1 = await t.api<Found[]>(`/api/v1/accounts/search?${query}`);
  const v2 = await t.api<{ accounts: Found[] }>(`/api/v2/search?${query}&type=accounts`);
  expect([v1.status, v2.status]).toEqual([200, 200]);
  const accts = v1.body.map((account) => account.acct);
  expect(v2.body.accounts.map((account) => account.acct)).toEqual(accts);
  return accts;
}

async function v1(t: Setup, q: string, extra = ""): Promise<string[]> {
  const { status, body } = await t.api<Found[]>(`/api/v1/accounts/search?q=${encodeURIComponent(q)}${extra}`);
  expect(status).toBe(200);
  return body.map((account) => account.acct);
}

// Bob on remote.example, and the target he moves to.
async function bobWorld(displayName = "") {
  const t = await setup();
  const bob = await seedAccount(t.store, { username: "bob", domain: "remote.example", displayName });
  const target = await seedAccount(t.store, { username: "target", domain: "to.example" });
  return { t, bob, target };
}

describe("account search and moved accounts", () => {
  it("leaves a moved account out of a bare username, a prefix and a colliding address, with or without following", async () => {
    const t = await setup();
    const other = await seedAccount(t.store, {
      username: "bob",
      domain: "remote.example.other",
      followersCount: 3,
    });
    const target = await seedAccount(t.store, { username: "target", domain: "to.example" });
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      ALICE,
      other,
    );
    const queries = ["bob", "bo", "bob@remote.example"];
    // The guarded branch runs: each finds the account before it moves.
    for (const q of queries) {
      expect(await both(t, q), q).toContain("bob@remote.example.other");
      expect(await both(t, q, "&following=true"), q).toContain("bob@remote.example.other");
    }
    await moveTo(t.store, other, target);
    for (const q of queries) {
      expect(await both(t, q), q).not.toContain("bob@remote.example.other");
      expect(await both(t, q, "&following=true"), q).not.toContain("bob@remote.example.other");
    }
  });

  it("lists a moved account by its exact address, as the shared parser reads one", async () => {
    const { t, bob, target } = await bobWorld("bob@remote.example@staff bob@remote.example@kopje.test");
    const idna = await seedAccount(t.store, { username: "bob", domain: "xn--bcher-kva.example" });
    await moveTo(t.store, bob, target);
    await moveTo(t.store, idna, target);
    for (const q of ["bob@remote.example", "@BOB@Remote.Example", "acct:bob@remote.example"]) {
      expect(await both(t, q), q).toEqual(["bob@remote.example"]);
    }
    expect(await both(t, "bob@bücher.example")).toEqual(["bob@xn--bcher-kva.example"]);
    // The other moved bob is left out of each, as a non-exact match.
    expect(await both(t, "bob@xn--bcher-kva.example")).toEqual(["bob@xn--bcher-kva.example"]);
    // A query the parser refuses (a second @, a space) is never an exact address, though the display name holds it:
    // found before the move, left out after.
    const malformed = ["bob@remote.example@staff", "bob@remote.example@kopje.test", "bob@remote.example x"];
    await moveTo(t.store, bob, null);
    for (const q of malformed) {
      expect(await both(t, q), q).toContain("bob@remote.example");
    }
    await moveTo(t.store, bob, target);
    for (const q of malformed) {
      expect(await both(t, q), q).not.toContain("bob@remote.example");
    }
  });

  it("lists a moved exact address with following=true only while the viewer follows it", async () => {
    const { t, bob, target } = await bobWorld();
    await moveTo(t.store, bob, target);
    expect(await both(t, "bob@remote.example", "&following=true")).toEqual([]);
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      ALICE,
      bob,
    );
    expect(await both(t, "bob@remote.example", "&following=true")).toEqual(["bob@remote.example"]);
  });

  // One ranked sequence, cut by LIMIT and OFFSET: the moved exact address keeps its rank on whichever page it falls,
  // once across the pages, and no page skips an account (Mastodon lists it at offset 0 only:
  // docs/mastodon-deviations.md, Search).
  it("lists a moved exact address once across the pages, early or late", async () => {
    const { t, bob, target } = await bobWorld();
    await moveTo(t.store, bob, target);
    // Early: ranked first (the exact username, then followers).
    expect(await both(t, "bob@remote.example", "&limit=1")).toEqual(["bob@remote.example"]);
    // Late: outranked by matches with more followers, each holding the query text.
    const outranking = ["bob@remote.example.other", "bob@remote.example.net", "bob@remote.example.org"];
    for (const [i, domain] of ["remote.example.other", "remote.example.net", "remote.example.org"].entries()) {
      await seedAccount(t.store, { username: "bob", domain, followersCount: 10 - i });
    }
    const pages: string[][] = [];
    for (let offset = 0; offset < 6; offset++) {
      pages.push(await both(t, "bob@remote.example", `&limit=1&offset=${offset}`));
    }
    expect(pages.flat()).toEqual([...outranking, "bob@remote.example"]);
    expect(await both(t, "bob@remote.example", "&limit=2&offset=2")).toEqual([
      "bob@remote.example.org",
      "bob@remote.example",
    ]);
  });

  it("reads a move as the presenter does: any shown target leaves the account out, an unshown one does not", async () => {
    const { t, bob } = await bobWorld();
    const local = await seedAccount(t.store, { username: "carol" });
    expect(await both(t, "bob")).toContain("bob@remote.example");
    for (const [n, kind] of SHOWN_TARGETS.entries()) {
      await moveTo(t.store, bob, await targetOf(t.store, kind, local, n));
      expect(await both(t, "bob"), kind).not.toContain("bob@remote.example");
    }
    for (const [n, kind] of UNSHOWN_TARGETS.entries()) {
      await moveTo(t.store, bob, await targetOf(t.store, kind, local, 10 + n));
      expect(await both(t, "bob"), kind).toContain("bob@remote.example");
    }
    expect(DANGLING).toMatch(/^\d+$/);
    // A move being resolved is no move.
    await moveTo(t.store, bob, null);
    await sql(t.store, "UPDATE accounts SET move_pending = 1 WHERE id = ?", bob);
    expect(await both(t, "bob")).toContain("bob@remote.example");
  });

  it("finds the account again once its target's purge clears the move", async () => {
    const { t, bob } = await bobWorld();
    const target = await targetOf(t.store, "deleting", ALICE, 0);
    await moveTo(t.store, bob, target);
    expect(await both(t, "bob")).not.toContain("bob@remote.example");
    await purge(t.store, target);
    expect(await sql(t.store, "SELECT moved_to_account_id FROM accounts WHERE id = ?", bob)).toEqual([
      { moved_to_account_id: null },
    ]);
    expect(await both(t, "bob")).toContain("bob@remote.example");
  });

  // Exhaustion at the cap is as on main: an eligible account outside every candidate window is not found, and one
  // inside a window full of moved accounts is.
  it("finds an eligible account behind moved prefix matches only when a window admits it", async () => {
    // `fillers` moved accounts whose username starts with "xq" and sorts before E's (xqa..., E is "xqz"); E itself;
    // then `newer` accounts that match nothing, newer than E.
    const build = async (fillers: number, newer: number) => {
      const t = await setup();
      const target = await seedAccount(t.store, { username: "target", domain: "to.example" });
      const insert = (from: string, count: number, username: string) =>
        sql(
          t.store,
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
					INSERT INTO accounts (id, uri, username, domain, search_text)
					SELECT CAST(CAST(?1 AS INTEGER) + i AS TEXT), 'https://fill.test/users/' || ?3 || i, ?3 || printf('%06d', i),
						'fill.test', ?3 || printf('%06d', i) || '@fill.test'
					FROM n`,
          from,
          count,
          username,
        );
      if (fillers > 0) {
        await insert("800000000000000000", fillers, "xqa");
        await sql(
          t.store,
          "UPDATE accounts SET moved_to_account_id = ? WHERE id >= '800000000000000000' AND id < '800000000001000000'",
          target,
        );
      }
      const e = await seedAccount(t.store, { username: "xqz", domain: "e.test" });
      if (newer > 0) {
        await insert("900000000000000000", newer, "n");
      }
      const counts = await sql<{ moved: number; newer: number }>(
        t.store,
        `SELECT (SELECT count(*) FROM accounts WHERE moved_to_account_id IS NOT NULL AND username LIKE 'xqa%') AS moved,
					(SELECT count(*) FROM accounts WHERE rowid > (SELECT rowid FROM accounts WHERE id = ?)) AS newer`,
        e,
      );
      expect(counts).toEqual([{ moved: fillers, newer }]);
      return t;
    };
    // Full prefix window of moved accounts, E past the newest window: not found, as on main.
    const full = await build(ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT);
    expect(await v1(full, "xq")).toEqual([]);
    // One filler fewer: the prefix window admits E, and the moved fillers take no place in the page.
    expect(await v1(await build(ACCOUNT_PREFIX_LIMIT - 1, ACCOUNT_RECENT_LIMIT), "xq")).toEqual(["xqz@e.test"]);
    // E among the newest: the recent window admits it.
    expect(await v1(await build(ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT - 1), "xq")).toEqual(["xqz@e.test"]);
  }, 120_000);
});

describe("search resolution and moved accounts", () => {
  // A, stored as alias@canonical.example and moved to T, resolved from the address alias@alternate.example, whose
  // WebFinger names A; A's display name holds the query text, so unmoved it is also a non-exact match. B and C hold
  // it too and rank after A.
  async function resolveWorld(moved: boolean, webfinger = true) {
    const t = await setup();
    const target = await mastodonActor(t.web, "t", { origin: "https://to.example" });
    const a = await mastodonActor(t.web, "alias", {
      origin: "https://canonical.example",
      extra: { name: "alias@alternate.example", ...(moved ? { movedTo: target.uri } : {}) },
    });
    if (moved) {
      t.web.serve(target.uri, { ...target.document, alsoKnownAs: [a.uri] });
      // T is stored first, so A's document names a held destination.
      expect((await t.api(`/api/v2/search?q=${encodeURIComponent(target.uri)}&resolve=true`)).status).toBe(200);
    }
    if (webfinger) {
      serveWebFinger(t.web, "acct:alias@alternate.example", "acct:alias@canonical.example", a.uri);
    }
    // A stored through its own address.
    const stored = await t.api<{ accounts: Found[] }>(
      `/api/v2/search?q=${encodeURIComponent("alias@canonical.example")}&resolve=true&type=accounts`,
    );
    expect(stored.body.accounts.map((account) => account.acct)).toEqual(["alias@canonical.example"]);
    const state = await sql<{ moved: string | null }>(
      t.store,
      "SELECT (SELECT m.uri FROM accounts m WHERE m.id = a.moved_to_account_id) AS moved FROM accounts a WHERE a.uri = ?",
      a.uri,
    );
    expect(state).toEqual([{ moved: moved ? target.uri : null }]);
    await seedAccount(t.store, {
      username: "bee",
      domain: "b.example",
      displayName: "alias@alternate.example",
      followersCount: 2,
    });
    await seedAccount(t.store, {
      username: "sea",
      domain: "c.example",
      displayName: "alias@alternate.example",
      followersCount: 1,
    });
    return { t, a, target };
  }

  const pages = async (t: Setup, q: string) => {
    const out: string[][] = [];
    for (const offset of [0, 1, 2]) {
      out.push(await v1(t, q, `&resolve=true&limit=1&offset=${offset}`));
    }
    return out;
  };

  it("prepends a resolved moved account, and later pages skip as Mastodon's do", async () => {
    const { t } = await resolveWorld(true);
    expect(await pages(t, "alias@alternate.example")).toEqual([["alias@canonical.example"], ["sea@c.example"], []]);
  });

  it("pages an unmoved resolved account as one of the matches", async () => {
    const { t } = await resolveWorld(false);
    expect(await pages(t, "alias@alternate.example")).toEqual([
      ["alias@canonical.example"],
      ["bee@b.example"],
      ["sea@c.example"],
    ]);
  });

  it("answers only the search's own results without the resolution", async () => {
    const { t } = await resolveWorld(true, false);
    expect((await pages(t, "alias@alternate.example"))[0]).toEqual(["bee@b.example"]);
  });

  // The repeat main has: an outranking match B and moved A queried by A's own address, at limit=1, answer A at offset
  // 0 (resolved, prepended) and again at offset 1 (found [B, A], A the exact address).
  it("answers a moved canonical exact address at offsets 0 and 1 behind an outranking match", async () => {
    const { t } = await resolveWorld(true);
    await seedAccount(t.store, { username: "alias", domain: "canonical.example.other", followersCount: 5 });
    expect(await v1(t, "alias@canonical.example", "&limit=2")).toEqual([
      "alias@canonical.example.other",
      "alias@canonical.example",
    ]);
    expect(await v1(t, "alias@canonical.example", "&resolve=true&limit=1")).toEqual(["alias@canonical.example"]);
    expect(await v1(t, "alias@canonical.example", "&resolve=true&limit=1&offset=1")).toEqual([
      "alias@canonical.example",
    ]);
  });

  it("answers a moved account by its uri", async () => {
    const { t, a } = await resolveWorld(true);
    const { status, body } = await t.api<{ accounts: (Found & { moved?: { acct: string } })[] }>(
      `/api/v2/search?q=${encodeURIComponent(a.uri)}&resolve=true`,
    );
    expect(status).toBe(200);
    expect(body.accounts.map((account) => [account.acct, account.moved?.acct])).toEqual([
      ["alias@canonical.example", "t@to.example"],
    ]);
  });
});

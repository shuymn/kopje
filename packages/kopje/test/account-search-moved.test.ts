import { describe, expect, it } from "vitest";

import { ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT } from "../src/domain/accounts";
import { seedAccount, sql } from "./api-helpers";
import { seedFollow } from "./federation-helpers";
import { mastodonActor, serveWebFinger } from "./inbox-helpers";
import { ACCOUNT_SEARCHES, type Acct, ALICE, setup, type Setup } from "./inbox-status-helpers";
import { DANGLING, moveTo, purge, seedNumberedAccounts, SHOWN_TARGETS, targetOf, UNSHOWN_TARGETS } from "./moved-lists";

// Mastodon v4.7.5 account/search.rb:61,84,102 (moved_to_account_id IS NULL), unless the query is the exact address
// (AccountSearchService#exact_match). R14: search resolution answers a moved account.

const [V2, V1] = ACCOUNT_SEARCHES;

async function both(t: Setup, q: string, extra = ""): Promise<string[]> {
  const params = `q=${encodeURIComponent(q)}${extra}`;
  const answers: string[][] = [];
  const statuses: number[] = [];
  for (const search of [V1, V2]) {
    const { status, body } = await t.api(search.path(params));
    statuses.push(status);
    answers.push(status === 200 ? search.accounts(body).map((account) => account.acct) : []);
  }
  expect(statuses).toEqual([200, 200]);
  expect(answers[1]).toEqual(answers[0]);
  return answers[0]!;
}

async function v1(t: Setup, q: string, extra = ""): Promise<string[]> {
  const { status, body } = await t.api(V1.path(`q=${encodeURIComponent(q)}${extra}`));
  expect(status).toBe(200);
  return V1.accounts(body).map((account) => account.acct);
}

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
    await seedFollow(t.store, ALICE, other);
    const queries = ["bob", "bo", "bob@remote.example"];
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
    expect(await both(t, "bob@xn--bcher-kva.example")).toEqual(["bob@xn--bcher-kva.example"]);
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
    await seedFollow(t.store, ALICE, bob);
    expect(await both(t, "bob@remote.example", "&following=true")).toEqual(["bob@remote.example"]);
  });

  // Mastodon lists a moved exact address at offset 0 only (docs/mastodon-deviations.md, Search).
  it("lists a moved exact address once across the pages, early or late", async () => {
    const { t, bob, target } = await bobWorld();
    await moveTo(t.store, bob, target);
    expect(await both(t, "bob@remote.example", "&limit=1")).toEqual(["bob@remote.example"]);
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

  it("finds an eligible account behind moved prefix matches only when a window admits it", async () => {
    // `fillers` moved accounts whose username sorts before E's ("xqz"), then `newer` accounts that match nothing.
    const build = async (fillers: number, newer: number) => {
      const t = await setup();
      const target = await seedAccount(t.store, { username: "target", domain: "to.example" });
      if (fillers > 0) {
        await seedNumberedAccounts(t.store, "800000000000000000", fillers, "xqa", "fill.test");
        await sql(
          t.store,
          "UPDATE accounts SET moved_to_account_id = ? WHERE id >= '800000000000000000' AND id < '800000000001000000'",
          target,
        );
      }
      const e = await seedAccount(t.store, { username: "xqz", domain: "e.test" });
      if (newer > 0) {
        await seedNumberedAccounts(t.store, "900000000000000000", newer, "n", "fill.test");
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
    const full = await build(ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT);
    expect(await v1(full, "xq")).toEqual([]);
    expect(await v1(await build(ACCOUNT_PREFIX_LIMIT - 1, ACCOUNT_RECENT_LIMIT), "xq")).toEqual(["xqz@e.test"]);
    expect(await v1(await build(ACCOUNT_PREFIX_LIMIT, ACCOUNT_RECENT_LIMIT - 1), "xq")).toEqual(["xqz@e.test"]);
  }, 120_000);
});

describe("search resolution and moved accounts", () => {
  // A is stored as alias@canonical.example and resolved from alias@alternate.example, whose WebFinger names A; B and C
  // rank after A.
  async function resolveWorld(moved: boolean, webfinger = true) {
    const t = await setup();
    const target = await mastodonActor(t.web, "t", { origin: "https://to.example" });
    const a = await mastodonActor(t.web, "alias", {
      origin: "https://canonical.example",
      extra: { name: "alias@alternate.example", ...(moved ? { movedTo: target.uri } : {}) },
    });
    if (moved) {
      t.web.serve(target.uri, { ...target.document, alsoKnownAs: [a.uri] });
      expect((await t.api(`/api/v2/search?q=${encodeURIComponent(target.uri)}&resolve=true`)).status).toBe(200);
    }
    if (webfinger) {
      serveWebFinger(t.web, "acct:alias@alternate.example", "acct:alias@canonical.example", a.uri);
    }
    const stored = await t.api<{ accounts: Acct[] }>(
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
    const { status, body } = await t.api<{ accounts: (Acct & { moved?: { acct: string } })[] }>(
      `/api/v2/search?q=${encodeURIComponent(a.uri)}&resolve=true`,
    );
    expect(status).toBe(200);
    expect(body.accounts.map((account) => [account.acct, account.moved?.acct])).toEqual([
      ["alias@canonical.example", "t@to.example"],
    ]);
  });
});

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { usernameSql } from "../src/domain/profile-bounds";
import { sql } from "./api-helpers";
import { LEGACY } from "./federation-helpers";
import { community, post, remoteAccount } from "./status-helpers";

// #1888: every /@ link is built from the shown username (usernameSql), which is the stored one for every route
// username (ID-5), and stays cut for a name outside it.

const ORIGIN = "https://kopje.test";
const AP = { headers: { accept: "application/activity+json" } };

async function shownOf(store: Parameters<typeof sql>[0], literal: string): Promise<{ type: string; hex: string }> {
  return runInDurableObject(store, (_instance, state) => {
    const row = state.storage.sql
      .exec<{ type: string; hex: string }>(
        `SELECT typeof(shown) AS type, hex(shown) AS hex FROM (SELECT ${usernameSql("v")} AS shown FROM (SELECT ${literal} AS v))`,
      )
      .one();
    return { type: row.type, hex: row.hex };
  });
}

const hex = (text: string) => [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0")).join("");
const text = (value: string) => ({ type: "text", hex: hex(value).toUpperCase() });
const quoted = (value: string) => `'${value}'`;

describe("the shown username", () => {
  it("is the stored one for a route username, and cut as before for any other value", async () => {
    const h = await community(["alice"]);
    const p = `a~${"b".repeat(253)}`;
    const rows: [string, { type: string; hex: string }][] = [
      [quoted("b".repeat(255)), text("b".repeat(255))],
      [quoted("b".repeat(256)), text("b".repeat(255))],
      [quoted(`${"b".repeat(254)}~`), text(`${"b".repeat(254)}~`)],
      [quoted(`~${"b".repeat(254)}`), text(`~${"b".repeat(254)}`)],
      [quoted(`${"b".repeat(255)}~`), text(`${"b".repeat(255)}~`.slice(0, 42))],
      [quoted(p), text(p)],
      [quoted(`${p}b`), text(p.slice(0, 42))],
      [quoted("-a"), text("-a")],
      [quoted("a."), text("a.")],
      [quoted("~"), text("~")],
      [quoted(`a+${"b".repeat(50)}`), text(`a+${"b".repeat(50)}`.slice(0, 42))],
      ["CAST(X'610062' AS TEXT)", { type: "text", hex: "61" }],
      ["CAST(X'617E00' AS TEXT)", { type: "text", hex: "617E" }],
      ["X'61'", { type: "blob", hex: "61" }],
      ["X'617E62'", { type: "blob", hex: "617E62" }],
      [`X'617E${"62".repeat(50)}'`, { type: "blob", hex: `617E${"62".repeat(40)}` }],
      [quoted(""), text("")],
    ];
    const seen = [];
    for (const [literal] of rows) {
      seen.push([
        literal.length > 40 ? `${literal.slice(0, 20)}…(${literal.length})` : literal,
        await shownOf(h.store, literal),
      ]);
    }
    expect(seen).toEqual(
      rows.map(([literal, shown]) => [
        literal.length > 40 ? `${literal.slice(0, 20)}…(${literal.length})` : literal,
        shown,
      ]),
    );
  });

  // A name of 43 to 255 bytes with `~` was cut at 42, so its links opened an account holding that prefix.
  it("links a long name with ~ to its own account, not to the one holding its 42-character prefix", async () => {
    const h = await community(["alice", "dave"]);
    const { alice, dave } = h.users;
    const long = `a~${"b".repeat(45)}`;
    const rename = (id: string, username: string) =>
      sql(
        h.store,
        "UPDATE accounts SET username = ?, uri = ? WHERE id = ?",
        username,
        `${ORIGIN}/ap/users/${username}`,
        id,
      );
    await rename(alice.id, long);
    await rename(dave.id, long.slice(0, 42));
    await sql(h.store, "UPDATE local_accounts SET pubkey = ?", LEGACY.pubkey);
    const account = await (await h.request(`/api/v1/accounts/${alice.id}`)).json<{ username: string; url: string }>();
    expect(account).toMatchObject({ username: long, url: `${ORIGIN}/@${long}` });
    const status = await post(h, alice, { status: "hello" });
    expect(status.url).toBe(`${ORIGIN}/@${long}/${status.id}`);
    const urls: string[] = [account.url, String(status.url), `${account.url}/featured`];
    for (const url of urls) {
      const page = await h.request(new URL(url).pathname);
      expect([url.length, page.status]).toEqual([url.length, 200]);
      expect(await page.text()).toContain(`@${long}@kopje.test`);
    }
    expect(await (await h.request(`/@${long}`, AP)).json()).toMatchObject({ id: `${ORIGIN}/ap/users/${long}` });
  });

  it("shows each boundary route username whole in the account's username and url", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    for (const username of ["b".repeat(255), `${"b".repeat(254)}~`, `~${"b".repeat(254)}`, "-a", "a."]) {
      await sql(
        h.store,
        "UPDATE accounts SET username = ?, uri = ? WHERE id = ?",
        username,
        `${ORIGIN}/ap/users/${username}`,
        alice.id,
      );
      const account = await (await h.request(`/api/v1/accounts/${alice.id}`)).json<{ username: string; url: string }>();
      expect(account).toMatchObject({ username, url: `${ORIGIN}/@${username}` });
    }
  });

  // No inbound path stores a remote username with `~`; a restored row with one is shown whole, within the same bound.
  it("shows a restored remote username with ~ whole", async () => {
    const h = await community(["alice"]);
    const name = `r~${"b".repeat(60)}`;
    const id = await remoteAccount(h.store, "r");
    await sql(h.store, "UPDATE accounts SET username = ? WHERE id = ?", name, id);
    const account = await (await h.request(`/api/v1/accounts/${id}`)).json<{ username: string; acct: string }>();
    expect(account).toMatchObject({ username: name, acct: `${name}@remote.example` });
  });
});

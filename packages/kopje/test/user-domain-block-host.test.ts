import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { Relationship } from "../src/domain/accounts";
import { uriHostSql } from "../src/domain/audience";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, bearer, json, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { toHex, uriHostStatement, type UriHostRow } from "./domain-walk-reference";
import { BUILD, runStoreJobs } from "./helpers";
import { community, getJson, remoteAccount, remoteFollows, type User } from "./status-helpers";

// VIS-15: a user's domain block matches an account by its actor id's host as the instance's block walk reads it
// (uriHostSql), also on a restored id that is not valid UTF-8.

type Hosts = { host: string; main: string };

const asText = (text: string) => new TextEncoder().encode(text);

async function hostsOf(h: ApiHarness, uri: Uint8Array): Promise<Hosts> {
  const row = await runInDurableObject(h.store, (_instance, state) =>
    state.storage.sql.exec<UriHostRow>(uriHostStatement(uriHostSql), toHex(uri)).one(),
  );
  return { host: row.host, main: row.main };
}

async function restored(h: ApiHarness, alice: User, uri: Uint8Array): Promise<string> {
  const r = await remoteAccount(h.store, "r", "elsewhere.example");
  await sql(h.store, "UPDATE accounts SET uri = CAST(unhex(?) AS TEXT) WHERE id = ?", toHex(uri), r);
  await remoteFollows(h.store, alice.id, r);
  return r;
}

async function domainBlocking(h: ApiHarness, alice: User, r: string): Promise<boolean> {
  const { status, body } = await getJson<Relationship[]>(h, `/api/v1/accounts/relationships?id[]=${r}`, alice.token);
  expect(status).toBe(200);
  return body[0]!.domain_blocking;
}

const restoredBlock = (h: ApiHarness, alice: User, hex: string) =>
  sql(h.store, "INSERT INTO domain_blocks (account_id, domain) VALUES (?, CAST(unhex(?) AS TEXT))", alice.id, hex);

const following = (h: ApiHarness, alice: User, r: string) =>
  sql(h.store, "SELECT count(*) AS n FROM follows WHERE account_id = ? AND target_account_id = ?", alice.id, r);

describe("a user's domain block of a restored actor id with a stray continuation run (VIS-15)", () => {
  // A run inside the host: SQLite's instr counts it with the character before it and substr does not, so the
  // character cut ends two bytes early. Both hosts hold the run, which no domain the API takes can, so a restored block
  // row names each.
  const STRAY_HOST = Uint8Array.from([0xc2, 0x2e, 0x80, 0x2e, ...asText("a.b.c.d.e.f.g.hhh")]);
  const STRAY_ID = Uint8Array.from([...asText("https://"), ...STRAY_HOST, ...asText("/u")]);

  it("is read by the host uriHostSql reads, not by the shorter character cut, in the relationship", async () => {
    const h = await community(["alice"]);
    const alice = h.users.alice;
    const r = await restored(h, alice, STRAY_ID);
    const hosts = await hostsOf(h, STRAY_ID);
    expect(hosts.host).toBe(toHex(STRAY_HOST));
    expect(hosts.main).toBe(toHex(STRAY_HOST.subarray(0, STRAY_HOST.length - 2)));

    await restoredBlock(h, alice, hosts.main);
    expect(await domainBlocking(h, alice, r)).toBe(false);
    await restoredBlock(h, alice, hosts.host);
    expect(await domainBlocking(h, alice, r)).toBe(true);
  });

  it("ends the follow in a restored cleanup of a block of that host, comparing the stored block's bytes", async () => {
    const h = await community(["alice"]);
    const alice = h.users.alice;
    const r = await restored(h, alice, STRAY_ID);
    await restoredBlock(h, alice, toHex(STRAY_HOST));
    await sql(
      h.store,
      `INSERT INTO domain_block_cleanups (domain_block_id, bound, created_at)
				SELECT id, (SELECT max(id) FROM follows), ? FROM domain_blocks WHERE account_id = ?`,
      NOW,
      alice.id,
    );
    expect(await following(h, alice, r)).toEqual([{ n: 1 }]);
    expect(await runStoreJobs(h.store, BUILD, { now: NOW })).toMatchObject({ pending: false });
    expect(await sql(h.store, "SELECT count(*) AS n FROM domain_block_cleanups")).toEqual([{ n: 0 }]);
    expect(await following(h, alice, r)).toEqual([{ n: 0 }]);
  });

  // A run before `://` leaves the host valid UTF-8, so the block can come through the API: the byte cut reads
  // blocked.example where the character cut starts inside `://` and reads ''.
  const SCHEME_ID = Uint8Array.from([...asText("https"), 0x80, ...asText("://blocked.example/u")]);
  const BLOCKED = "blocked.example";

  async function schemeWorld() {
    const h = await community(["alice"]);
    const alice = h.users.alice;
    const r = await restored(h, alice, SCHEME_ID);
    expect(await hostsOf(h, SCHEME_ID)).toEqual({ host: toHex(asText(BLOCKED)), main: "" });
    const credential = { tokenHash: await sha256Hex(alice.token), scope: "write:blocks" as const, now: NOW };
    return { h, alice, r, credential };
  }

  it("counts the account in the preview of a block of the byte cut's host, not of the character cut's", async () => {
    const { h, alice, credential } = await schemeWorld();
    const preview = await getJson(h, `/api/v1/domain_blocks/preview?domain=${BLOCKED}`, alice.token);
    expect(preview).toEqual({ status: 200, body: { following_count: 1, followers_count: 0 } });
    expect(await h.store.previewDomainBlock(BUILD, { credential, domain: "" })).toEqual({
      status: "ok",
      value: { following_count: 0, followers_count: 0 },
    });
  });

  it("ends the follow and marks the relationship on a block of the byte cut's host", async () => {
    const { h, alice, r } = await schemeWorld();
    expect(await domainBlocking(h, alice, r)).toBe(false);
    const blocked = await h.request("/api/v1/domain_blocks", bearer(alice.token, json({ domain: BLOCKED })));
    expect(blocked.status).toBe(200);
    expect(await following(h, alice, r)).toEqual([{ n: 0 }]);
    expect(await domainBlocking(h, alice, r)).toBe(true);
  });

  it("neither ends the follow nor marks the relationship on a block of the character cut's host", async () => {
    const { h, alice, r, credential } = await schemeWorld();
    expect(await h.store.blockDomain(BUILD, { credential, domain: "", now: NOW })).toEqual({
      status: "ok",
      value: { status: "ok" },
    });
    expect(await sql(h.store, "SELECT domain FROM domain_blocks WHERE account_id = ?", alice.id)).toEqual([
      { domain: "" },
    ]);
    expect(await sql(h.store, "SELECT count(*) AS n FROM domain_block_cleanups")).toEqual([{ n: 0 }]);
    expect(await following(h, alice, r)).toEqual([{ n: 1 }]);
    expect(await domainBlocking(h, alice, r)).toBe(false);
  });
});

describe("the actor host a user's domain block reads of a valid UTF-8 id (VIS-15)", () => {
  // Each form's host by the byte cut equals the character cut's, byte for byte, so every block decides alike.
  const IDS = [
    ["ASCII", "https://blocked.example/users/a", "blocked.example"],
    ["IDN punycode", "https://xn--bcher-kva.example/u", "xn--bcher-kva.example"],
    ["trailing dots", "https://blocked.example../u", "blocked.example"],
    ["port", "https://blocked.example:8443/u", "blocked.example"],
    ["userinfo", "https://user@blocked.example/u", "user@blocked.example"],
    ["userinfo with a password", "https://user:pw@blocked.example/u", "user"],
    ["non-ASCII host", "https://bücher.example/u", "bücher.example"],
    ["non-ASCII userinfo", "https://ü@blocked.example:443/u", "ü@blocked.example"],
    ["astral host", "https://😀.example/u", "😀.example"],
  ] as const;

  it.each(IDS)("%s", async (_form, id, host) => {
    const h = await community(["alice"]);
    const alice = h.users.alice;
    const r = await restored(h, alice, asText(id));
    expect(await hostsOf(h, asText(id))).toEqual({ host: toHex(asText(host)), main: toHex(asText(host)) });
    expect(await domainBlocking(h, alice, r)).toBe(false);
    await restoredBlock(h, alice, toHex(asText(host)));
    expect(await domainBlocking(h, alice, r)).toBe(true);
  });
});

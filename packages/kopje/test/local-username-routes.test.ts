import { describe, expect, it } from "vitest";

import { sql } from "./api-helpers";
import { ALICE, DAVE, localStatus, setup, type Setup } from "./inbox-status-helpers";

// ID-5: a local account holding a route username (isRouteUsername) has every document under its stored actor id
// served, in the stored spelling alone.

const T = "2026-11-19T00:00:00.000Z";
const LOCAL = "https://kopje.test";
const AP_GET = { headers: { accept: "application/activity+json" } };
const C = "500000000000000001";
const D = "500000000000000002";
const I = "600000000000000001";
const J = "600000000000000002";
const STAMP = "0123456789abcdef0123456789abcdef";

// Alice owns C with dave's item I, is the accepted member of dave's D (item J), is quoted by dave under STAMP, and
// pins a public and a followers-only post.
async function world(): Promise<Setup> {
  const t = await setup();
  const collection = (id: string, owner: string) =>
    sql(
      t.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
			VALUES (?, ?, 1, 'c', 0, 1, ?3, ?3)`,
      id,
      owner,
      T,
    );
  const item = (id: string, of: string, member: string) =>
    sql(
      t.store,
      `INSERT INTO collection_items (id, collection_id, account_id, state, position, created_at, updated_at)
			VALUES (?, ?, ?, 1, 1, ?4, ?4)`,
      id,
      of,
      member,
      T,
    );
  await collection(C, ALICE);
  await collection(D, DAVE);
  await item(I, C, DAVE);
  await item(J, D, ALICE);
  const quoted = await localStatus(t, { status: "quoted", visibility: "public" });
  const quoting = await localStatus(t, { status: "quoting", visibility: "public" }, "dave");
  await sql(
    t.store,
    `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, authorization_id, updated_at)
		VALUES (?, ?, ?, ?, 'accepted', ?, ?)`,
    quoting.id,
    quoted.uri,
    quoted.id,
    ALICE,
    STAMP,
    T,
  );
  for (const visibility of ["public", "private"]) {
    const pinned = await localStatus(t, { status: visibility, visibility });
    const response = await t.request(`/api/v1/statuses/${pinned.id}/pin`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(response.status).toBe(200);
  }
  return t;
}

async function renamed(t: Setup, username: string): Promise<string> {
  const uri = new URL(`/ap/users/${username}`, LOCAL).href;
  await sql(t.store, "UPDATE accounts SET username = ?, uri = ? WHERE id = ?", username, uri, ALICE);
  return uri;
}

// Each document of the account as `u` spells it, and the id each answers with.
const documents = (u: string) => ({
  featuredCollections: `/ap/users/${u}/featured_collections`,
  collection: `/ap/users/${u}/collections/${C}`,
  json: `/ap/users/${u}/collections/${C}.json`,
  item: `/ap/users/${u}/collection_items/${I}`,
  authorization: `/ap/users/${u}/feature_authorizations/${J}`,
  stamp: `/ap/users/${u}/quote_authorizations/${STAMP}`,
});

const emitted = (stored: string) => ({
  featuredCollections: [200, `${stored}/featured_collections`],
  collection: [200, `${stored}/collections/${C}`],
  json: [200, `${stored}/collections/${C}`],
  item: [200, `${stored}/collection_items/${I}`],
  authorization: [200, `${stored}/feature_authorizations/${J}`],
  stamp: [200, `${stored}/quote_authorizations/${STAMP}`],
});

async function answered(t: Setup, paths: Record<string, string>): Promise<Record<string, [number, string | null]>> {
  const out: Record<string, [number, string | null]> = {};
  for (const [name, path] of Object.entries(paths)) {
    const response = await t.request(path, AP_GET);
    out[name] = [response.status, response.ok ? (await response.json<{ id: string }>()).id : null];
  }
  return out;
}

// The pins collection's id and each pin, a bare string as it is or its id, type and author for an object (Mastodon
// reads a pin only from a string or a Note).
type Pin = string | { id: unknown; type?: unknown; attributedTo?: unknown };
type Pins = { status: number; id: string | null; items: Pin[] };

async function pins(t: Setup, u: string): Promise<Pins> {
  const response = await t.request(`/ap/users/${u}/collections/featured`, AP_GET);
  if (!response.ok) {
    return { status: response.status, id: null, items: [] };
  }
  const body = await response.json<{ id: string; orderedItems?: unknown[] }>();
  const items = (body.orderedItems ?? []).map((item) =>
    typeof item === "string" ? item : embedded(item as Record<string, unknown>),
  );
  return { status: response.status, id: body.id, items };
}

const embedded = ({ id, type, attributedTo }: Record<string, unknown>): Pin =>
  type === "Note" ? { id, type, attributedTo } : { id };

async function pinned(t: Setup): Promise<Record<string, string>> {
  const rows = await sql<{ uri: string; visibility: string }>(
    t.store,
    "SELECT s.uri, s.visibility FROM status_pins p JOIN statuses s ON s.id = p.status_id WHERE p.account_id = ?",
    ALICE,
  );
  return Object.fromEntries(rows.map((row) => [row.visibility, row.uri]));
}

const notFound = (paths: Record<string, string>) =>
  Object.fromEntries(Object.keys(paths).map((name) => [name, [404, null]]));

// Each refused by the routes' former class [A-Za-z0-9_]{1,64}.
const ROUTE_USERNAMES = ["-a", "a.", "a~b", "b".repeat(255), `${"b".repeat(254)}~`];

describe("a local account holding a route username (#1811)", () => {
  it("has every document served under its stored actor id, and none in another case", async () => {
    const t = await world();
    for (const username of ROUTE_USERNAMES) {
      const stored = await renamed(t, username);
      expect({ username, answers: await answered(t, documents(username)) }).toEqual({
        username,
        answers: emitted(stored),
      });
      const upper = documents(username.toUpperCase());
      expect({ username, answers: await answered(t, upper) }).toEqual({ username, answers: notFound(upper) });
      expect({ username, pins: (await pins(t, username.toUpperCase())).status }).toEqual({ username, pins: 404 });
    }
  });

  it("has its followers-only pin served as a bare id", async () => {
    const t = await world();
    const uris = await pinned(t);
    for (const username of ROUTE_USERNAMES) {
      const stored = await renamed(t, username);
      expect({ username, pins: await pins(t, username) }).toEqual({
        username,
        pins: {
          status: 200,
          id: `${stored}/collections/featured`,
          items: [uris.private, { id: uris.public, type: "Note", attributedTo: stored }],
        },
      });
    }
  });

  // Read on the raw path: Hono would decode a%7Eb to a~b.
  it("serves none of its documents under a percent-encoded spelling", async () => {
    const t = await world();
    await renamed(t, "a~b");
    const encoded = documents("a%7Eb");
    expect(await answered(t, encoded)).toEqual(notFound(encoded));
    expect((await pins(t, "a%7Eb")).status).toBe(404);
    expect(await answered(t, documents("a~b"))).toEqual(emitted(`${LOCAL}/ap/users/a~b`));
  });

  // An earlier cutover could convert it, and its actor is served; the predicate refuses it on the captured segment.
  it("serves no document of an owner holding 256 letters, and leaves its pins as Fedify writes them", async () => {
    const t = await world();
    const username = "b".repeat(256);
    await renamed(t, username);
    const paths = documents(username);
    expect(await answered(t, paths)).toEqual(notFound(paths));
    expect((await t.request(`/ap/users/${username}`, AP_GET)).status).toBe(200);
    const uris = await pinned(t);
    expect(await pins(t, username)).toEqual({
      status: 200,
      id: `${LOCAL}/ap/users/${username}/collections/featured`,
      items: [{ id: uris.private }, { id: uris.public, type: "Note", attributedTo: `${LOCAL}/ap/users/${username}` }],
    });
  });
});

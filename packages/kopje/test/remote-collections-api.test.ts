import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { ACTOR_URI_LIMIT } from "../src/platform/identity-bounds";
import { COLLECTION_DESCRIPTION_LENGTH, COLLECTION_NAME_LENGTH } from "../src/platform/stored-bounds";
import { adminClaims, adminHarness, adminTeam, setTeamAccess } from "./access-helpers";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import {
  checkRound,
  checkUntilQuiet,
  collection,
  collectionRows,
  COLLECTIONS_ONLY,
  featuredOwner,
  item,
  items,
  PENDING,
  requestSync,
  serveAuthorization,
  serveCollections,
  storedMember,
  storedOwner,
  syncAll,
} from "./featured-collection-helpers";
import { mastodonActor } from "./inbox-helpers";
import { ALICE, ALICE_URI, AS, OTHER, type Setup, setup } from "./inbox-status-helpers";
import { jobsRung } from "./move-helpers";

// R45; Mastodon's ResolveURLService#process_url and FetchRemoteFeaturedCollectionService.

type Presented = {
  id: string;
  uri: string;
  url: string;
  name: string;
  description: string | null;
  local: boolean;
  account_id: string;
  items: { state: string; account_id?: string }[];
};
type Found = { accounts: unknown[]; statuses: unknown[]; hashtags: unknown[]; collections: Presented[] };

const search = async (t: Setup, q: string, extra = "") =>
  (await t.api<Found>(`/api/v2/search?resolve=true&q=${encodeURIComponent(q)}${extra}`)).body;

async function world() {
  const t = await setup();
  const owner = await featuredOwner(t.web, "owner", COLLECTIONS_ONLY);
  const kept = await storedMember(t, "kept", OTHER);
  const gone = await storedMember(t, "gone", OTHER);
  const entries = [item(owner, kept), item(owner, gone), item(owner, { uri: ALICE_URI })];
  const listed = collection(owner, entries);
  serveAuthorization(t.web, entries[0]!, listed.id);
  serveCollections(t.web, owner, [[listed]]);
  const ownerId = await storedOwner(t, owner);
  await syncAll(t);
  expect(await checkRound(t)).toBe(false);
  const keptId = (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", kept.uri))[0]!.id;
  return { t, owner, ownerId, listed, keptId };
}

describe("remote collections through the API (5-T8)", () => {
  it("presents one as stored, its description the sanitized HTML, showing only its accepted members", async () => {
    const { t, ownerId, listed, keptId } = await world();
    const [stored] = await collectionRows(t);
    const expected = {
      uri: listed.id,
      url: listed.url,
      name: listed.name,
      description: stored!.description,
      local: false,
      account_id: ownerId,
      items: [expect.objectContaining({ state: "accepted", account_id: keptId })],
    };
    const list = await t.api<{ collections: Presented[] }>(`/api/v1/accounts/${ownerId}/collections`);
    expect(list.body.collections).toEqual([expect.objectContaining(expected)]);
    const id = list.body.collections[0]!.id;
    const shown = await t.api<{ collection: Presented; accounts: { id: string }[] }>(`/api/v1/collections/${id}`);
    expect(shown.body.collection).toEqual(expect.objectContaining(expected));
    expect(shown.body.accounts.map((a) => a.id).toSorted()).toEqual([ownerId, keptId].toSorted());
    expect(stored!.description).toContain("<b>description</b>");
  });

  it("presents an item's created_at from its published, else the time Kopje received it, and keeps it on a revision", async () => {
    const t = await setup();
    const owner = await featuredOwner(t.web, "owner", COLLECTIONS_ONLY);
    const PUBLISHED = {
      valid: ["2020-05-01T12:00:00Z", "2020-05-01T12:00:00.000Z"],
      absent: [undefined, new Date(NOW).toISOString()],
      unparsable: ["yesterday", new Date(NOW).toISOString()],
      future: ["2999-01-01T00:00:00Z", new Date(NOW).toISOString()],
      unstorable: ["-000001-01-01T00:00:00Z", new Date(NOW).toISOString()],
    } as const;
    const members = await Promise.all(Object.keys(PUBLISHED).map((name) => storedMember(t, name, OTHER)));
    const entries = Object.values(PUBLISHED).map(([published], n) => ({ ...item(owner, members[n]!), published }));
    const listed = collection(owner, entries);
    entries.forEach((entry) => serveAuthorization(t.web, entry, listed.id));
    serveCollections(t.web, owner, [[listed]]);
    const ownerId = await storedOwner(t, owner);
    await syncAll(t);
    await checkUntilQuiet(t);
    const memberIds = await Promise.all(
      members.map(
        async (member) =>
          (await sql<{ id: string }>(t.store, "SELECT id FROM accounts WHERE uri = ?", member.uri))[0]!.id,
      ),
    );
    type Shown = { id: string; items: { account_id?: string; created_at: string }[] };
    const createdAt = async () => {
      const list = await t.api<{ collections: Shown[] }>(`/api/v1/accounts/${ownerId}/collections`);
      const shown = await t.api<{ collection: Shown }>(`/api/v1/collections/${list.body.collections[0]!.id}`);
      return memberIds.map((id) => shown.body.collection.items.find((entry) => entry.account_id === id)?.created_at);
    };
    expect(await createdAt()).toEqual(Object.values(PUBLISHED).map(([, shown]) => shown));

    // A revision keeps its created_at.
    const revised = {
      ...entries[0]!,
      featureAuthorization: `${entries[0]!.featureAuthorization}/b`,
      published: "2021-01-01T00:00:00Z",
    };
    serveAuthorization(t.web, revised, listed.id);
    serveCollections(t.web, owner, [[{ ...listed, orderedItems: [revised, ...entries.slice(1)] }]]);
    await requestSync(t, ownerId);
    await syncAll(t);
    await checkUntilQuiet(t);
    expect((await createdAt())[0]).toBe(PUBLISHED.valid[1]);
  });

  it("leaves a remote collection listing a local account out of its in_collections", async () => {
    const { t } = await world();
    expect((await items(t)).map((row) => row.object_uri)).not.toContain(ALICE_URI);
    const memberships = await t.api<{ collections: unknown[] }>(`/api/v1/accounts/${ALICE}/in_collections`);
    expect(memberships).toEqual({ status: 200, body: { collections: [] } });
  });
});

describe("search with resolve=true of a remote collection (5-T8)", () => {
  it("answers a stored collection's uri as stored, after its fetch, and only where collections are searched", async () => {
    const { t, listed } = await world();
    t.web.serve(listed.id, { "@context": AS, ...listed, name: "renamed" });
    const found = await search(t, listed.id);
    expect(found).toMatchObject({ accounts: [], statuses: [], hashtags: [] });
    expect(found.collections.map((c) => [c.uri, c.name])).toEqual([[listed.id, listed.name]]);
    expect(t.web.fetched).toContain(listed.id);
    expect((await search(t, listed.id, "&type=collections")).collections.map((c) => c.uri)).toEqual([listed.id]);
    expect((await search(t, listed.id, "&type=accounts")).collections).toEqual([]);
    // As Mastodon's: process_url_from_db finds no collection after a failed fetch.
    t.web.fail(listed.id, 503);
    expect((await search(t, listed.id)).collections).toEqual([]);
  });

  it("stores and answers a fetched collection of a stored owner, through its page's alternate too", async () => {
    const { t, owner, ownerId } = await world();
    const member = await storedMember(t, "fresh", OTHER);
    await syncAll(t);
    const entry = item(owner, member);
    const fetched = collection(owner, [entry]);
    t.web.serve(fetched.id, { "@context": AS, ...fetched });
    t.queue.pending.length = 0;
    const found = await search(t, fetched.id);
    expect(found.collections.map((c) => [c.uri, c.account_id, c.items])).toEqual([[fetched.id, ownerId, []]]);
    expect(await items(t, fetched.id)).toMatchObject([{ uri: entry.id, state: PENDING, check_due_at: NOW }]);
    expect(await sql(t.store, "SELECT account_id FROM collection_syncs")).toEqual([]);
    expect(jobsRung(t.queue)).toBe(true);

    const other = collection(owner, []);
    const page = `${owner.uri.replace("/users/", "/@")}/collections/page`;
    t.web.serve(other.id, { "@context": AS, ...other });
    t.web.serveRaw(
      page,
      `<html><head><link rel="alternate" type="application/activity+json" href="${other.id}"></head></html>`,
      "text/html",
    );
    t.queue.pending.length = 0;
    expect((await search(t, page, "&type=collections")).collections.map((c) => c.uri)).toEqual([other.id]);
    expect(jobsRung(t.queue)).toBe(false);

    // Its fetched document is not applied.
    const renamed = `${page}-renamed`;
    t.web.serve(fetched.id, { "@context": AS, ...fetched, name: "renamed", orderedItems: [] });
    t.web.serveRaw(
      renamed,
      `<html><head><link rel="alternate" type="application/activity+json" href="${fetched.id}"></head></html>`,
      "text/html",
    );
    expect((await search(t, renamed)).collections.map((c) => [c.uri, c.name])).toEqual([[fetched.id, fetched.name]]);
    expect(await items(t, fetched.id)).toMatchObject([{ uri: entry.id }]);
  });

  // Mastodon 4.7.7 answers 403 to the whole search (CollectionPolicy#show?); docs/mastodon-deviations.md, Search.
  it("answers an empty result for a stored collection whose owner is suspended, the collection kept", async () => {
    const { t, listed, ownerId } = await world();
    t.web.serve(listed.id, { "@context": AS, ...listed });
    expect((await search(t, listed.id)).collections.map((c) => c.uri)).toEqual([listed.id]);
    await sql(
      t.store,
      "UPDATE accounts SET suspended_at = ?, suspension_source = 'account' WHERE id = ?",
      new Date(NOW).toISOString(),
      ownerId,
    );
    const answer = await t.api<Found>(`/api/v2/search?resolve=true&q=${encodeURIComponent(listed.id)}`);
    expect(answer).toEqual({ status: 200, body: { accounts: [], statuses: [], hashtags: [], collections: [] } });
    expect((await collectionRows(t)).map((row) => row.uri)).toContain(listed.id);
  });

  it("stores nothing for a collection whose owner Kopje does not store, or that its owner does not attribute", async () => {
    const { t, owner } = await world();
    const stranger = await mastodonActor(t.web, "stranger", { origin: OTHER });
    const unknown = collection(stranger, []);
    t.web.serve(unknown.id, { "@context": AS, ...unknown });
    const forged = collection(owner, [], { attributedTo: stranger.uri });
    t.web.serve(forged.id, { "@context": AS, ...forged });
    for (const uri of [unknown.id, forged.id]) {
      expect((await search(t, uri)).collections).toEqual([]);
    }
    expect((await collectionRows(t)).map((row) => row.uri)).not.toContain(unknown.id);
    expect((await collectionRows(t)).map((row) => row.uri)).not.toContain(forged.id);
  });
});

// HTML-3: rows a writer stored present their ids as stored; the presenter judges them as the writer did.
describe("a remote collection's ids as presented", () => {
  type Owner = Awaited<ReturnType<typeof featuredOwner>>;
  const add = (owner: Owner, object: unknown) => ({
    "@context": AS,
    type: "Add",
    actor: owner.uri,
    target: owner.featuredCollections,
    object,
  });

  // The collection the owner's Add stores, read back with how its list and its own read present it.
  async function added(extra: Record<string, unknown>) {
    const t = await setup();
    const owner = await featuredOwner(t.web, "owner", COLLECTIONS_ONLY);
    serveCollections(t.web, owner, [[]]);
    const ownerId = await storedOwner(t, owner);
    await syncAll(t);
    const sent = collection(owner, [], extra);
    expect(await t.post(owner, add(owner, sent))).toBe(202);
    const [stored] = await sql<{ id: string; uri: string; url: string | null }>(
      t.store,
      "SELECT id, uri, url FROM collections WHERE account_id = ?",
      ownerId,
    );
    const list = await t.api<{ collections: Presented[] }>(`/api/v1/accounts/${ownerId}/collections`);
    const own = await t.api<{ collection: Presented }>(`/api/v1/collections/${stored!.id}`);
    const links = ({ uri, url }: Presented) => ({ uri, url });
    return { sent, stored: stored!, presented: [list.body.collections.map(links), [links(own.body.collection)]] };
  }

  it("presents ids the writer stored outside their normalized form byte for byte", async () => {
    const uri = "https://MASTODON.example:443/users/owner/collections/a\\b";
    const { stored, presented } = await added({ id: uri });
    expect(stored.uri).toBe(uri);
    expect(new URL(uri).href).not.toBe(uri);
    expect(presented).toEqual([[{ uri, url: stored.url }], [{ uri, url: stored.url }]]);
  });

  it("presents a stored url other than the uri as stored", async () => {
    const url = "https://Pages.example:443/@owner/c\\1";
    const { sent, stored, presented } = await added({ url });
    expect([stored.uri, stored.url]).toEqual([sent.id, url]);
    expect(presented).toEqual([[{ uri: sent.id, url }], [{ uri: sent.id, url }]]);
  });

  it("presents the uri as the url of a collection stored without one", async () => {
    const { sent, stored, presented } = await added({ url: undefined });
    expect([stored.uri, stored.url]).toEqual([sent.id, null]);
    expect(presented).toEqual([[{ uri: sent.id, url: sent.id }], [{ uri: sent.id, url: sent.id }]]);
  });

  // The first named limit: actorUriSql reads an owner's actor id past ACTOR_URI_LIMIT, or one not TEXT, as no id, so
  // no origin, and the row stays readable by its id.
  it("presents uri '' for a collection whose owner's actor id is past ACTOR_URI_LIMIT or not TEXT, keeping the row", async () => {
    const t = await setup();
    const owner = await featuredOwner(t.web, "owner", COLLECTIONS_ONLY);
    serveCollections(t.web, owner, [[]]);
    const ownerId = await storedOwner(t, owner);
    await syncAll(t);
    const long = `${owner.uri}/${"a".repeat(ACTOR_URI_LIMIT)}`;
    await sql(t.store, "UPDATE accounts SET uri = ? WHERE id = ?", long, ownerId);
    const fetched = collection({ ...owner, uri: long }, [], {
      id: `${owner.uri}/collections/long`,
      url: `${owner.uri.replace("/users/", "/@")}/collections/long`,
    });
    t.web.serve(fetched.id, { "@context": AS, ...fetched });
    const found = await search(t, fetched.id);
    expect((await collectionRows(t)).map((row) => row.uri)).toEqual([fetched.id]);
    const id = (await sql<{ id: string }>(t.store, "SELECT id FROM collections WHERE uri = ?", fetched.id))[0]!.id;
    const presented = async () =>
      [
        ...(await t.api<{ collections: Presented[] }>(`/api/v1/accounts/${ownerId}/collections`)).body.collections,
        (await t.api<{ collection: Presented }>(`/api/v1/collections/${id}`)).body.collection,
      ].map((c) => [c.id, c.uri, c.url]);
    expect(found.collections.map((c) => [c.id, c.uri, c.url])).toEqual([[id, "", fetched.url]]);
    expect(await presented()).toEqual([
      [id, "", fetched.url],
      [id, "", fetched.url],
    ]);
    await sql(t.store, "UPDATE accounts SET uri = CAST(? AS BLOB) WHERE id = ?", owner.uri, ownerId);
    expect(await presented()).toEqual([
      [id, "", fetched.url],
      [id, "", fetched.url],
    ]);
  });

  it("answers a search for a stored collection whose id is off its owner's origin and text past its bounds as its own read does", async () => {
    const { t, listed } = await world();
    const moved = `${OTHER}/c/1`;
    await sql(
      t.store,
      "UPDATE collections SET uri = ?1, name = CAST(unhex(?2) AS TEXT), description = CAST(unhex(?3) AS TEXT) WHERE uri = ?4",
      moved,
      "c0808080".repeat(COLLECTION_NAME_LENGTH.remote),
      "c0808080".repeat(COLLECTION_DESCRIPTION_LENGTH.remote),
      listed.id,
    );
    const id = (await sql<{ id: string }>(t.store, "SELECT id FROM collections WHERE uri = ?", moved))[0]!.id;
    t.web.serve(moved, { "@context": AS, ...listed, id: moved });
    const found = await search(t, moved);
    expect(
      found.collections.map(({ id, uri, url, name, description }) => ({ id, uri, url, name, description })),
    ).toEqual([
      { id, uri: "", url: listed.url, name: "\uFFFD".repeat(COLLECTION_NAME_LENGTH.remote), description: null },
    ]);
    const own = await t.api<{ collection: Presented }>(`/api/v1/collections/${id}`);
    expect(found.collections).toEqual([own.body.collection]);
  });

  // The configured domain's exception: a collection whose id is on the Store's configured domain, here one sync wrote
  // before the configured domain was changed to its owner's.
  it("presents no uri and no url for a collection sync wrote on the instance's domain after a domain change", async () => {
    const t = await setup();
    const owner = await featuredOwner(t.web, "owner", COLLECTIONS_ONLY);
    serveCollections(t.web, owner, [[]]);
    const ownerId = await storedOwner(t, owner);
    await syncAll(t);
    expect(await collectionRows(t)).toEqual([]);
    const domain = new URL(owner.uri).host;
    const team = await adminTeam();
    await setTeamAccess(t.store, team);
    const admin = adminHarness(t.store, team);
    expect((await admin.post(adminClaims(), "/admin/config", { values: { domain } })).status).toBe(200);
    const sent = collection(owner, [], { url: undefined });
    serveCollections(t.web, owner, [[sent]]);
    await requestSync(t, ownerId);
    await syncAll(t);
    expect((await collectionRows(t))[0]?.uri).toBe(sent.id);
    const request = new Request(`https://${domain}/api/v1/accounts/${ownerId}/collections`, {
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    const response = await t.app.fetch(request, t.env, createExecutionContext());
    expect(response.status).toBe(200);
    const body = await response.json<{ collections: Presented[] }>();
    expect(body.collections.map(({ uri, url }) => [uri, url])).toEqual([["", ""]]);
  });
});

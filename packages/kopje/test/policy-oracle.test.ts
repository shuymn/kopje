import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { getAccount, getAccounts, relationships } from "../src/domain/accounts";
import {
  accountSearchListedSql,
  annualReportCountedSql,
  availableLocalSql,
  availableSql,
  cardEligibleSql,
  collectionFoundSql,
  collectionItemShownSql,
  collectionListedSql,
  collectionShownSql,
  blockedSql,
  blocksSql,
  canView,
  conversationMutedSql,
  domainBlocksSql,
  endorsementListedSql,
  endorsementsShownSql,
  featureApprovalSql,
  filteredForSql,
  findableBySql,
  followableBySql,
  followListedSql,
  followListsShownSql,
  homeFilterSql,
  inCollectionsSql,
  inDomainSql,
  listableSql,
  listedForSql,
  mayFeatureSql,
  mentionableBySql,
  movedRowSql,
  notifiedSql,
  quotePolicySql,
  quoteReads,
  remoteReportStatusIds,
  shownSql,
  visibleSql,
} from "../src/domain/audience";
import { publicDomainBlocks } from "../src/domain/instance-domain-blocks";
import type { StoreStub } from "../src/platform/store-client";
import { migratedStore } from "./helpers";
import { type ModelCollectionKey, NOTIFICATION_TYPES, PolicyModel, type Viewer } from "./policy-model";
import {
  accountId,
  BLOCKABLE_DOMAINS,
  REMOTE_DOMAINS,
  runs,
  statusId,
  type World,
  worldArb,
  writeWorld,
} from "./policy-world";

// The policy oracle (docs/visibility.md, "The oracle and the bounds harness"): each fragment of src/domain/audience.ts
// is evaluated in the Store over every relevant pair of a generated world (test/policy-world.ts) and must accept
// exactly what the plain model of its rule (test/policy-model.ts) accepts. A failure prints the shrunk world, the pairs
// only one side accepts, and the seed to replay it with (FC_SEED=<seed> pnpm vitest run test/policy-oracle.test.ts).

// Cases per property: each costs one Store round trip, so the file stays within a few seconds.
const CASES = 150;

// Viewers: every account and the anonymous viewer (NULL). The list rules (listableSql, homeFilterSql) are checked for
// the viewers their callers judge: a local account or the anonymous viewer.
const VIEWERS = "(SELECT id FROM accounts UNION ALL SELECT NULL)";
const LIST_VIEWERS = "(SELECT account_id AS id FROM local_accounts UNION ALL SELECT NULL)";

type Evaluate = (db: Db, world: World) => string[];
type Expect = (model: PolicyModel) => string[];

// Readable names for the keys both sides produce.
function namer(world: World) {
  const names = new Map<string | null, string>([[null, "anonymous"]]);
  world.accounts.forEach((account, i) => names.set(accountId(i), account.name));
  world.statuses.forEach((status, i) => names.set(statusId(i), status.name));
  return (...ids: (string | null)[]) => ids.map((id) => names.get(id) ?? String(id)).join(" ");
}

function viewers(world: World): Viewer[] {
  return [null, ...world.accounts.map((_, i) => i)];
}

function listViewers(world: World): Viewer[] {
  return [null, ...world.accounts.flatMap((account, i) => (account.local ? [i] : []))];
}

function accounts(world: World): number[] {
  return world.accounts.map((_, i) => i);
}

function statuses(world: World): number[] {
  return world.statuses.map((_, i) => i);
}

function name(world: World, x: Viewer): string {
  return x === null ? "anonymous" : (world.accounts[x]?.name ?? String(x));
}

describe("the policy fragments agree with the model of their rules", () => {
  let store: StoreStub;
  beforeAll(async () => {
    store = await migratedStore();
  });

  async function agree(evaluate: Evaluate, expected: Expect): Promise<void> {
    await fc.assert(
      fc.asyncProperty(worldArb, async (world) => {
        const actual = await runInDurableObject(store, (_instance, state) => {
          writeWorld(state.storage.sql, world);
          return evaluate(new Db(state.storage.sql), world);
        });
        const model = new Set(expected(new PolicyModel(world)));
        const sql = new Set(actual);
        expect({
          onlySql: [...sql].filter((key) => !model.has(key)).toSorted(),
          onlyModel: [...model].filter((key) => !sql.has(key)).toSorted(),
        }).toEqual({ onlySql: [], onlyModel: [] });
      }),
      runs(CASES),
    );
  }

  // Rows of x (and y) ids a query accepts, named.
  function pairs(query: string, ...params: SqlStorageValue[]): Evaluate {
    return (db, world) => {
      const named = namer(world);
      return db
        .all<{ x: string | null; y?: string | null }>(query, ...params)
        .map((row) => (row.y === undefined ? named(row.x) : named(row.x, row.y)));
    };
  }

  it("availableSql (R1)", () =>
    agree(pairs(`SELECT a.id AS x FROM accounts a WHERE ${availableSql("a.id")}`), (m) =>
      accounts(m.world).flatMap((x) => (m.available(x) ? [name(m.world, x)] : [])),
    ));

  // The local form, over the local accounts it is given.
  it("availableLocalSql (R1)", () =>
    agree(
      pairs(`SELECT a.id AS x FROM accounts a JOIN local_accounts l ON l.account_id = a.id
				WHERE ${availableLocalSql("l")}`),
      (m) =>
        accounts(m.world).flatMap((x) =>
          m.world.accounts[x]?.local === true && m.available(x) ? [name(m.world, x)] : [],
        ),
    ));

  type AccountFragment = (owner: string, x: string) => string;
  type AccountModel = (m: PolicyModel, owner: number, x: number) => boolean;

  // The (owner, x) pairs of accounts a two-account predicate accepts, in the Store and in the model.
  const accountPairsSql = (fragment: AccountFragment) =>
    pairs(`SELECT o.id AS x, a.id AS y FROM accounts o CROSS JOIN accounts a WHERE ${fragment("o.id", "a.id")}`);
  const accountPairsModel = (model: AccountModel) => (m: PolicyModel) =>
    accounts(m.world).flatMap((owner) =>
      accounts(m.world).flatMap((x) => (model(m, owner, x) ? [`${name(m.world, owner)} ${name(m.world, x)}`] : [])),
    );

  // Every (owner, x) pair of accounts a two-account predicate accepts.
  function accountPairs(fragment: AccountFragment, model: AccountModel) {
    return agree(accountPairsSql(fragment), accountPairsModel(model));
  }

  const followable: AccountFragment = (viewer, x) => followableBySql(x, viewer);
  const followableModel: AccountModel = (m, viewer, x) => m.followableBy(x, viewer);

  it("blocksSql", () => accountPairs(blocksSql, (m, owner, x) => m.blocks(owner, x)));

  it("domainBlocksSql", () => accountPairs(domainBlocksSql, (m, owner, x) => m.domainBlocks(owner, x)));

  it("blockedSql", () => accountPairs(blockedSql, (m, owner, x) => m.blocked(owner, x)));

  it("mentionableBySql (R17)", () =>
    accountPairs(
      (author, x) => mentionableBySql(x, author),
      (m, author, x) => m.mentionableBy(x, author),
    ));

  it("followableBySql (R21)", () => accountPairs(followable, followableModel));

  // A fixed world in which a remote account some viewer could otherwise follow has moved, so the moved branch of both
  // sides runs whatever the generator drew.
  it("followableBySql (R21) over a world whose otherwise followable account has moved", async () => {
    const base: World = { ...fc.sample(worldArb, { seed: 1561, numRuns: 1 })[0]!, moves: [], pending: [] };
    const unmoved = new PolicyModel(base);
    const from = base.accounts.findIndex(
      (account, x) => !account.local && base.accounts.some((_, viewer) => unmoved.followableBy(x, viewer)),
    );
    expect(from).toBeGreaterThan(-1);
    const world: World = { ...base, moves: [{ from, to: 0 }] };
    const { stored, actual } = await runInDurableObject(store, (_instance, state) => {
      writeWorld(state.storage.sql, world);
      const db = new Db(state.storage.sql);
      return {
        stored: db.all("SELECT id, moved_to_account_id FROM accounts WHERE moved_to_account_id IS NOT NULL"),
        actual: accountPairsSql(followable)(db, world),
      };
    });
    expect(stored).toEqual([{ id: accountId(from), moved_to_account_id: accountId(0) }]);
    const pairsOf = accountPairsModel(followableModel);
    const expected = pairsOf(new PolicyModel(world));
    expect(actual.toSorted()).toEqual(expected.toSorted());
    expect(pairsOf(unmoved).filter((pair) => !expected.includes(pair)).length).toBeGreaterThan(0);
  });

  it("inDomainSql", () =>
    agree(
      (db, world) => {
        const named = namer(world);
        return db
          .all<{ x: string; domain: string }>(
            `SELECT a.id AS x, d.value AS domain FROM accounts a CROSS JOIN json_each(?1) d
						WHERE ${inDomainSql("a", "d.value")}`,
            JSON.stringify(BLOCKABLE_DOMAINS),
          )
          .map((row) => `${named(row.x)} ${row.domain}`);
      },
      (m) =>
        accounts(m.world).flatMap((x) =>
          BLOCKABLE_DOMAINS.flatMap((domain) => (m.inDomain(x, domain) ? [`${name(m.world, x)} ${domain}`] : [])),
        ),
    ));

  // Every (viewer, x) pair, the anonymous viewer included, a viewer's account predicate accepts at the world's time.
  function viewerAccountPairs(
    fragment: (x: string, viewer: string, now: string) => string,
    model: (m: PolicyModel, x: number, viewer: Viewer) => boolean,
  ) {
    return agree(
      (db, world) => {
        const query = `SELECT v.id AS x, a.id AS y FROM ${VIEWERS} v CROSS JOIN accounts a WHERE ${fragment("a.id", "v.id", "?1")}`;
        // Some account predicates have no time.
        return pairs(query, ...(query.includes("?1") ? [world.now] : []))(db, world);
      },
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          accounts(m.world).flatMap((x) =>
            model(m, x, viewer) ? [`${name(m.world, viewer)} ${name(m.world, x)}`] : [],
          ),
        ),
    );
  }

  it("filteredForSql (R7)", () => viewerAccountPairs(filteredForSql, (m, x, viewer) => m.filteredFor(x, viewer)));

  it("listedForSql (R12)", () => viewerAccountPairs(listedForSql, (m, x, viewer) => m.listedFor(x, viewer)));

  it("followListsShownSql (R13)", () =>
    viewerAccountPairs(followListsShownSql, (m, owner, viewer) => m.followListsShown(owner, viewer)));

  // Every (viewer, owner, x): x is listed among the owner's followers or following to the viewer.
  it("followListedSql (R13)", () =>
    agree(
      (db, world) => {
        const named = namer(world);
        return db
          .all<{ v: string | null; o: string; x: string }>(
            `SELECT v.id AS v, o.id AS o, a.id AS x FROM ${VIEWERS} v CROSS JOIN accounts o CROSS JOIN accounts a
						WHERE ${followListedSql("a.id", "o.id", "v.id", "?1")}`,
            world.now,
          )
          .map((row) => named(row.v, row.o, row.x));
      },
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          accounts(m.world).flatMap((owner) =>
            accounts(m.world).flatMap((x) =>
              m.followListed(x, owner, viewer)
                ? [`${name(m.world, viewer)} ${name(m.world, owner)} ${name(m.world, x)}`]
                : [],
            ),
          ),
        ),
    ));

  // R28 depends on no viewer: every account as an owner, and as an endorsed account.
  it("endorsementsShownSql (R28)", () =>
    agree(pairs(`SELECT a.id AS x FROM accounts a WHERE ${endorsementsShownSql("a.id")}`), (m) =>
      accounts(m.world).flatMap((owner) => (m.endorsementsShown(owner) ? [name(m.world, owner)] : [])),
    ));

  it("endorsementListedSql (R28)", () =>
    agree(pairs(`SELECT a.id AS x FROM accounts a WHERE ${endorsementListedSql("a.id")}`), (m) =>
      accounts(m.world).flatMap((x) => (m.endorsementListed(x) ? [name(m.world, x)] : [])),
    ));

  it("findableBySql (R14)", () => viewerAccountPairs(findableBySql, (m, x, viewer) => m.findableBy(x, viewer)));

  // R14 for account search's own results, read as a value (so 0 and 1 only, never NULL), over every (viewer, x) and
  // three bindings of the exact pair: x's own address (lowercased username, its domain: an exact address only for a
  // remote x, as findAccountIds binds NULL off the local host), the next account's, and NULL.
  const searchListed = (world: World, db: Db) => {
    const named = namer(world);
    const pair = (column: (r: string) => string) =>
      `CASE k.kind WHEN 'own' THEN ${column("a")} WHEN 'other' THEN ${column("o")} END`;
    return db
      .all<{ v: string | null; x: string; k: string; p: number | null }>(
        `SELECT v.id AS v, a.id AS x, k.kind AS k,
					${accountSearchListedSql(
            "a",
            "v.id",
            pair((r) => `${r}.domain`),
            pair((r) => `lower(${r}.username)`),
          )} AS p
				FROM ${VIEWERS} v CROSS JOIN accounts a
					CROSS JOIN (SELECT 'own' AS kind UNION ALL SELECT 'other' UNION ALL SELECT 'none') k
					LEFT JOIN accounts o ON o.id = (SELECT n.id FROM accounts n WHERE n.id > a.id ORDER BY n.id LIMIT 1)`,
      )
      .map((row) => `${named(row.v, row.x)} ${row.k} ${String(row.p)}`);
  };
  const searchListedModel = (m: PolicyModel) =>
    viewers(m.world).flatMap((viewer) =>
      accounts(m.world).flatMap((x) =>
        (["own", "other", "none"] as const).map((k) => {
          const exact = k === "own" && m.world.accounts[x]?.local === false;
          return `${name(m.world, viewer)} ${name(m.world, x)} ${k} ${m.searchListed(x, viewer, exact) ? 1 : 0}`;
        }),
      ),
    );

  it("accountSearchListedSql (R14's results)", () => agree((db, world) => searchListed(world, db), searchListedModel));

  // movedRowSql, read as a value, over every account.
  const movedRows = (world: World, db: Db) => {
    const named = namer(world);
    return db
      .all<{ x: string; p: number | null }>(`SELECT a.id AS x, ${movedRowSql("a")} AS p FROM accounts a`)
      .map((row) => `${named(row.x)} ${String(row.p)}`);
  };
  const movedRowsModel = (m: PolicyModel) => accounts(m.world).map((x) => `${name(m.world, x)} ${m.moved(x) ? 1 : 0}`);

  it("movedRowSql", () => agree((db, world) => movedRows(world, db), movedRowsModel));

  // A fixed world in which a remote account account search finds for some viewer has moved, so the moved branch of
  // both fragments runs whatever the generator drew: it is left out unless its own address is the query.
  it("accountSearchListedSql and movedRowSql over a world whose findable account has moved", async () => {
    const base: World = { ...fc.sample(worldArb, { seed: 1561, numRuns: 1 })[0]!, moves: [], pending: [] };
    const unmoved = new PolicyModel(base);
    const from = base.accounts.findIndex(
      (account, x) => !account.local && base.accounts.some((_, viewer) => unmoved.findableBy(x, viewer)),
    );
    expect(from).toBeGreaterThan(-1);
    const world: World = { ...base, moves: [{ from, to: 0 }] };
    const { listed, moved } = await runInDurableObject(store, (_instance, state) => {
      writeWorld(state.storage.sql, world);
      const db = new Db(state.storage.sql);
      return { listed: searchListed(world, db), moved: movedRows(world, db) };
    });
    const m = new PolicyModel(world);
    expect(listed.toSorted()).toEqual(searchListedModel(m).toSorted());
    expect(moved.toSorted()).toEqual(movedRowsModel(m).toSorted());
    expect(moved).toContain(`${name(world, from)} 1`);
    // The move changes the answers of the other and NULL bindings, not of its own address.
    const before = searchListedModel(unmoved);
    const changed = before.filter((key) => !listed.includes(key));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((key) => key.includes(` ${name(world, from)} `) && !key.includes(" own "))).toBe(true);
  });

  // Every (viewer, status) pair a status predicate accepts at the world's time: of every viewer, or of the list rules'.
  function viewerStatusPairs(
    fragment: (s: string, viewer: string, now: string) => string,
    model: (m: PolicyModel, s: number, viewer: Viewer) => boolean,
    lists = false,
  ) {
    return agree(
      (db, world) => {
        const query = `SELECT v.id AS x, st.id AS y FROM ${lists ? LIST_VIEWERS : VIEWERS} v CROSS JOIN statuses st
					WHERE ${fragment("st", "v.id", "?1")}`;
        // visibleSql has no time.
        return pairs(query, ...(query.includes("?1") ? [world.now] : []))(db, world);
      },
      (m) =>
        (lists ? listViewers(m.world) : viewers(m.world)).flatMap((viewer) =>
          statuses(m.world).flatMap((s) =>
            model(m, s, viewer) ? [`${name(m.world, viewer)} ${m.status(s).name}`] : [],
          ),
        ),
    );
  }

  it("visibleSql (R2)", () => viewerStatusPairs(visibleSql, (m, s, viewer) => m.visible(s, viewer)));

  it("cardEligibleSql (R43, status cards)", () =>
    agree(pairs(`SELECT st.id AS x FROM statuses st WHERE ${cardEligibleSql("st.id")}`), (m) =>
      statuses(m.world).flatMap((s) => (m.cardEligible(s) ? [m.status(s).name] : [])),
    ));

  // Over every local owner, the statuses its report counts: the caller names the author, the fragment the rest.
  it("annualReportCountedSql (R44, annual reports)", () =>
    agree(
      pairs(`SELECT l.account_id AS x, st.id AS y FROM local_accounts l CROSS JOIN statuses st
				WHERE st.account_id = l.account_id AND ${annualReportCountedSql("st")}`),
      (m) =>
        accounts(m.world)
          .filter((x) => m.world.accounts[x]?.local === true)
          .flatMap((owner) =>
            statuses(m.world).flatMap((s) =>
              m.reportCounted(s, owner) ? [`${name(m.world, owner)} ${m.status(s).name}`] : [],
            ),
          ),
    ));

  // R45's rows over a world, which carries none: one collection per account (discoverable for an even owner), an item
  // of every account in every collection in a state drawn from the pair, an unresolved pending item in each, and the
  // accounts' discoverable and locked flags drawn from their index.
  const collectionId = (o: number) => String(300000000000000000n + BigInt(o));
  const itemState = (o: number, x: number) => (o + 2 * x) % 4;
  // Whether a remote owner's collection lists the item (its uri set), each way for each state and member.
  const itemListed = (o: number, x: number) => (o + x) % 3 !== 0;
  const memberDiscoverable = (x: number) => x % 3 !== 2;
  const memberLocked = (x: number) => x % 2 === 1;
  // A remote account's stored canFeature (accounts.feature_policy), one of these by its index and the world's number
  // of follows, so that each meets the follows either way: none, public automatically, followers by hand, following
  // automatically with an unsupported manual half, an unsupported automatic half alone, itself alone (disabled) in
  // both, and followers automatically with following by hand. A local account's is 0.
  const FEATURE_POLICIES = [0, 2 << 16, 4, (8 << 16) | 1, 1 << 16, (16 << 16) | 16, (4 << 16) | 8];
  const memberPolicy = (world: World) => (x: number) =>
    FEATURE_POLICIES[(x + world.follows.length) % FEATURE_POLICIES.length]!;
  function withCollections(evaluate: Evaluate): Evaluate {
    return (db, world) => {
      db.run("DELETE FROM collection_items");
      db.run("DELETE FROM collections");
      const T = "2026-01-01T00:00:00.000Z";
      world.accounts.forEach((account, o) => {
        db.run(
          "UPDATE accounts SET discoverable = ?, locked = ?, feature_policy = ? WHERE id = ?",
          memberDiscoverable(o) ? 1 : 0,
          memberLocked(o) ? 1 : 0,
          account.local ? 0 : memberPolicy(world)(o),
          accountId(o),
        );
        db.run(
          `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, uri, created_at, updated_at)
					VALUES (?, ?, ?, 'c', 0, ?, ?, ?, ?)`,
          collectionId(o),
          accountId(o),
          account.local ? 1 : 0,
          o % 2 === 0 ? 1 : 0,
          account.local ? null : `https://remote.example/c/${o}`,
          T,
          T,
        );
        const items = [null, ...accounts(world)].map((x, n) => [
          String(400000000000000000n + BigInt(o * 1000 + n)),
          collectionId(o),
          x === null ? null : accountId(x),
          x === null ? `https://remote.example/u/${o}` : null,
          x === null ? 0 : itemState(o, x),
          !account.local && x !== null && itemListed(o, x) ? `https://remote.example/c/${o}/items/${n}` : null,
        ]);
        db.run(
          `INSERT INTO collection_items (id, collection_id, account_id, object_uri, state, position, uri, created_at,
						updated_at)
					SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, 1, value ->> 5, ?2, ?2
					FROM json_each(?1)`,
          JSON.stringify(items),
          T,
        );
      });
      return evaluate(db, world);
    };
  }

  // Every (viewer, owner, member) of an item a fragment over items accepts; the unresolved item's member is named so.
  function viewerItems(
    fragment: (i: string, c: string, viewer: string) => string,
    model: (m: PolicyModel, owner: number, member: number | null, state: number, viewer: Viewer) => boolean,
  ) {
    return agree(
      withCollections((db, world) => {
        const named = namer(world);
        return db
          .all<{ v: string | null; o: string; x: string | null }>(
            `SELECT v.id AS v, c.account_id AS o, i.account_id AS x FROM ${VIEWERS} v CROSS JOIN collections c
							JOIN collection_items i ON i.collection_id = c.id WHERE ${fragment("i", "c", "v.id")}`,
          )
          .map((row) => `${named(row.v, row.o)} ${row.x === null ? "unresolved" : named(row.x)}`);
      }),
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          accounts(m.world).flatMap((owner) =>
            [null, ...accounts(m.world)].flatMap((x) =>
              model(m, owner, x, x === null ? 0 : itemState(owner, x), viewer)
                ? [`${name(m.world, viewer)} ${name(m.world, owner)} ${x === null ? "unresolved" : name(m.world, x)}`]
                : [],
            ),
          ),
        ),
    );
  }

  // Every (viewer, owner) of a collection a fragment over collections accepts.
  function viewerCollections(
    fragment: (c: string, viewer: string) => string,
    model: (m: PolicyModel, owner: number, viewer: Viewer) => boolean,
  ) {
    return agree(
      withCollections(
        pairs(`SELECT v.id AS x, c.account_id AS y FROM ${VIEWERS} v CROSS JOIN collections c
					WHERE ${fragment("c", "v.id")}`),
      ),
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          accounts(m.world).flatMap((owner) =>
            model(m, owner, viewer) ? [`${name(m.world, viewer)} ${name(m.world, owner)}`] : [],
          ),
        ),
    );
  }

  it("collectionFoundSql (R45)", () =>
    viewerCollections(
      (c) => collectionFoundSql(c),
      (m, owner) => m.collectionFound(owner),
    ));

  it("collectionShownSql (R45)", () =>
    viewerCollections(collectionShownSql, (m, owner, viewer) => m.collectionShown(owner, viewer)));

  it("collectionListedSql (R45)", () =>
    viewerCollections(collectionListedSql, (m, owner, viewer) => m.collectionListed(owner, owner % 2 === 0, viewer)));

  it("collectionItemShownSql (R45)", () =>
    viewerItems(collectionItemShownSql, (m, owner, x, state, viewer) =>
      m.collectionItemShown(owner, x, state, viewer, x !== null && itemListed(owner, x)),
    ));

  it("inCollectionsSql (R45)", () =>
    viewerItems(inCollectionsSql, (m, owner, x, _state, viewer) => m.inCollections(owner, x, viewer)));

  it("mayFeatureSql (R45)", () =>
    agree(
      withCollections(
        pairs(
          `SELECT o.id AS x, a.id AS y FROM accounts o CROSS JOIN accounts a WHERE ${mayFeatureSql("o.id", "a.id")}`,
        ),
      ),
      (m) =>
        accounts(m.world).flatMap((owner) =>
          accounts(m.world).flatMap((x) =>
            m.mayFeature(owner, x, memberDiscoverable, memberLocked, memberPolicy(m.world))
              ? [`${name(m.world, owner)} ${name(m.world, x)}`]
              : [],
          ),
        ),
    ));

  it("featureApprovalSql (R45)", () =>
    agree(
      withCollections((db, world) => {
        const named = namer(world);
        return db
          .all<{ x: string | null; y: string; answer: string }>(
            `SELECT v.id AS x, a.id AS y, ${featureApprovalSql("a", "v.id")} AS answer FROM ${VIEWERS} v
							CROSS JOIN accounts a`,
          )
          .map((row) => `${named(row.x, row.y)} ${row.answer}`);
      }),
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          accounts(m.world).map(
            (x) =>
              `${name(m.world, viewer)} ${name(m.world, x)} ${m.featureApproval(x, viewer, memberDiscoverable, memberLocked, memberPolicy(m.world))}`,
          ),
        ),
    ));

  it("listableSql (R8)", () => viewerStatusPairs(listableSql, (m, s, viewer) => m.listable(s, viewer), true));

  it("homeFilterSql (R9)", () => viewerStatusPairs(homeFilterSql, (m, s, viewer) => m.homeFilter(s, viewer), true));

  // Every (reported account, reporter's domain, status) the remote reporter rule admits, each account's statuses named
  // at once, as an inbound Flag names them. The worlds stay below the follower probes' caps. Each branch of the rule
  // (a private status by a follower on the domain, a direct one by its mention) must occur in the run.
  it("remoteReportStatusIds (R34, a remote reporter)", async () => {
    const seen = { follower: 0, mention: 0 };
    await agree(
      (db, world) => {
        // Remote accounts are always drawn, so shownSql's admin.report rows (R15) judge remote senders too.
        expect(world.accounts.filter((account) => !account.local).length).toBeGreaterThanOrEqual(2);
        const named = namer(world);
        return accounts(world).flatMap((t) =>
          [...REMOTE_DOMAINS, "three.example"].flatMap((domain) =>
            remoteReportStatusIds(
              db,
              domain,
              accountId(t),
              world.statuses.map((_, s) => statusId(s)),
            ).map((row) => `${named(accountId(t))} ${domain} ${named(row.id)}`),
          ),
        );
      },
      (m) =>
        accounts(m.world).flatMap((t) =>
          [...REMOTE_DOMAINS, "three.example"].flatMap((domain) =>
            statuses(m.world).flatMap((s) => {
              if (!m.remoteReportable(s, t, domain)) {
                return [];
              }
              const visibility = m.status(s).visibility;
              seen.follower += visibility === "private" ? 1 : 0;
              seen.mention += visibility === "direct" || visibility === "limited" ? 1 : 0;
              return [`${name(m.world, t)} ${domain} ${m.status(s).name}`];
            }),
          ),
        ),
    );
    expect(seen.follower).toBeGreaterThan(0);
    expect(seen.mention).toBeGreaterThan(0);
  });

  it("canView (R3)", () =>
    agree(
      (db, world) => {
        const named = namer(world);
        const ids = viewers(world).map((viewer) => (viewer === null ? null : accountId(viewer)));
        return ids.flatMap((viewer) =>
          world.statuses.flatMap((_, s) => (canView(db, viewer, statusId(s)) ? [named(viewer, statusId(s))] : [])),
        );
      },
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          statuses(m.world).flatMap((s) =>
            m.viewable(s, viewer) ? [`${name(m.world, viewer)} ${m.status(s).name}`] : [],
          ),
        ),
    ));

  // Every (recipient, type, sender, status or none, warning or none, collection key or none) a local recipient is
  // shown, at the world's time; and, as notify writes them, without those about a status of a conversation the
  // recipient mutes. The first local account is the OAuth admin (R37). Each local account has a warning (R42), named by
  // its target, and a collection (withCollections), named by its owner: a collection notification names one's item
  // (its unresolved one) or the collection itself.
  const adminOf = (world: World) => {
    const index = world.accounts.findIndex((account) => account.local);
    return index < 0 ? null : index;
  };
  // The collection keys a notification is read with: none, and for a collection type also each account's collection by
  // its item and by itself. A collection arm decides by the key and the sender alone (R45: the sender's own collection,
  // by the type's kind), so the keys it refuses so (none, another owner's, the other kind's) come with no status and no
  // warning, and the one it may accept, the sender's own of the type's kind, with every status and warning: crossing
  // every key with them as well would repeat the same refusals and multiply the property's time.
  const COLLECTION_KINDS = { added_to_collection: "item", collection_update: "collection" } as const;
  function collectionKeys(world: World) {
    const every = [
      null,
      ...(["item", "collection"] as const).flatMap((kind) => accounts(world).map((owner) => ({ kind, owner }))),
    ];
    return (type: string, from: number, s: number | null, warned: number | null): (ModelCollectionKey | null)[] => {
      if (type !== "added_to_collection" && type !== "collection_update") {
        return [null];
      }
      return s === null && warned === null ? every : [{ kind: COLLECTION_KINDS[type], owner: from }];
    };
  }
  const adminIdOf = (world: World) => {
    const admin = adminOf(world);
    return admin === null ? null : accountId(admin);
  };
  it.for([
    ["shownSql (R15)", shownSql, "shown"],
    ["notifiedSql (R15, R31)", notifiedSql, "notified"],
  ] as const)("%s", ([, fragment, rule]) =>
    agree(
      withCollections((db, world) => {
        const named = namer(world);
        db.run(
          `INSERT INTO account_warnings (target_account_id, action, created_at)
						SELECT account_id, 'none', ? FROM local_accounts ORDER BY account_id`,
          world.now,
        );
        return db
          .all<{
            r: string;
            type: string;
            sender: string;
            status: string | null;
            warned: string | null;
            kind: string | null;
            owner: string | null;
          }>(
            `SELECT nr0.account_id AS r, nt.value AS type, nf.id AS sender, ns.id AS status, nw.target AS warned,
								nk.kind, nk.owner
							FROM local_accounts nr0 CROSS JOIN json_each(?1) nt CROSS JOIN accounts nf
							CROSS JOIN (SELECT id FROM statuses UNION ALL SELECT NULL) ns
							CROSS JOIN (SELECT id, target_account_id AS target FROM account_warnings UNION ALL SELECT NULL, NULL) nw
							CROSS JOIN (SELECT NULL AS item, NULL AS coll, NULL AS kind, NULL AS owner
								UNION ALL SELECT i.id, NULL, 'item', c.account_id FROM collections c
									JOIN collection_items i ON i.collection_id = c.id AND i.account_id IS NULL
								UNION ALL SELECT NULL, c.id, 'collection', c.account_id FROM collections c) nk
							WHERE CASE WHEN nt.value IN ('added_to_collection', 'collection_update')
									THEN (ns.id IS NULL AND nw.id IS NULL) OR (nk.owner = nf.id
										AND nk.kind = CASE nt.value WHEN 'added_to_collection' THEN 'item' ELSE 'collection' END)
									ELSE nk.kind IS NULL END
								AND ${fragment("nr0.account_id", "nt.value", "nf.id", "ns.id", "?2", "?3", "nw.id", "nk.item", "nk.coll")}`,
            JSON.stringify(NOTIFICATION_TYPES),
            world.now,
            adminIdOf(world),
          )
          .map(
            (row) =>
              `${named(row.r)} ${row.type} ${named(row.sender)} ${row.status === null ? "-" : named(row.status)} ${row.warned === null ? "-" : named(row.warned)} ${row.kind === null || row.owner === null ? "-" : `${row.kind}:${named(row.owner)}`}`,
          );
      }),
      ({ world }) => {
        const m = new PolicyModel(world, adminOf(world));
        const keys = collectionKeys(world);
        return accounts(m.world)
          .filter((r) => m.world.accounts[r]?.local === true)
          .flatMap((r) =>
            NOTIFICATION_TYPES.flatMap((type) =>
              accounts(m.world).flatMap((from) =>
                [null, ...statuses(m.world)].flatMap((s) =>
                  [null, ...accounts(m.world).filter((x) => m.world.accounts[x]?.local === true)].flatMap((warned) =>
                    keys(type, from, s, warned).flatMap((key) =>
                      m[rule](r, type, from, s, warned, key)
                        ? [
                            `${name(m.world, r)} ${type} ${name(m.world, from)} ${s === null ? "-" : m.status(s).name} ${warned === null ? "-" : name(m.world, warned)} ${key === null ? "-" : `${key.kind}:${name(m.world, key.owner)}`}`,
                          ]
                        : [],
                    ),
                  ),
                ),
              ),
            ),
          );
      },
    ),
  );

  // Every (viewer, status) with the quote the viewer is shown of it (R35): its state and quoted status, read as the
  // presenter reads them, and with the source asked for (the DELETE response).
  for (const source of [false, true]) {
    it(`quoteReads (R35${source ? ", with the source" : ""})`, () =>
      agree(
        (db, world) => {
          const named = namer(world);
          const all = world.statuses.map((_, s) => statusId(s));
          return viewers(world).flatMap((viewer) => {
            const id = viewer === null ? null : accountId(viewer);
            return quoteReads({ accountId: id, now: world.now })
              .of(db, all, source ? all : [])
              .map(
                (read) =>
                  `${named(id, read.status_id)} ${read.state} ${read.quoted_status_id === null ? "-" : named(read.quoted_status_id)}`,
              );
          });
        },
        (m) =>
          viewers(m.world).flatMap((viewer) =>
            statuses(m.world).flatMap((s) => {
              const read = m.quote(s, viewer, source);
              return read === null
                ? []
                : [
                    `${name(m.world, viewer)} ${m.status(s).name} ${read.state} ${read.quoted === null ? "-" : m.status(read.quoted).name}`,
                  ];
            }),
          ),
      ));
  }

  // Every (viewer, status) with what the status's quote policy answers the viewer as a quoter (R36, the policy part).
  it("quotePolicySql (R36)", () =>
    agree(
      (db, world) => {
        const named = namer(world);
        return db
          .all<{ x: string | null; y: string; answer: string }>(
            `SELECT qv.id AS x, qt.id AS y, ${quotePolicySql("qt", "qv.id")} AS answer
						FROM ${VIEWERS} qv CROSS JOIN statuses qt`,
          )
          .map((row) => `${named(row.x, row.y)} ${row.answer}`);
      },
      (m) =>
        viewers(m.world).flatMap((viewer) =>
          statuses(m.world).map((s) => `${name(m.world, viewer)} ${m.status(s).name} ${m.quotePolicy(s, viewer)}`),
        ),
    ));

  // Every (local account, status) whose conversation the account mutes.
  it("conversationMutedSql (R31)", () =>
    agree(
      pairs(
        `SELECT cr.account_id AS x, cs.id AS y FROM local_accounts cr CROSS JOIN statuses cs
				WHERE ${conversationMutedSql("cr.account_id", "cs.thread")}`,
      ),
      (m) =>
        accounts(m.world)
          .filter((r) => m.world.accounts[r]?.local === true)
          .flatMap((r) =>
            statuses(m.world).flatMap((s) =>
              m.conversationMuted(r, s) ? [`${name(m.world, r)} ${m.status(s).name}`] : [],
            ),
          ),
    ));

  // VIS-30: the public block list (instance-domain-blocks.ts publicDomainBlocks) for every setting pair and every
  // viewer that can hold a token (the local accounts, each with a token of its own) and the anonymous viewer.
  it("publicDomainBlocks (VIS-30)", async () => {
    const SETTINGS = [null, "disabled", "users", "all"] as const;
    await fc.assert(
      fc.asyncProperty(worldArb, async (world) => {
        const locals = listViewers(world).filter((v): v is number => v !== null);
        const actual = await runInDurableObject(store, (_instance, state) => {
          const sql = state.storage.sql;
          writeWorld(sql, world);
          sql.exec("UPDATE instance_domain_blocks SET public_comment = 'why ' || domain");
          sql.exec(
            `INSERT OR REPLACE INTO oauth_clients (id, secret, name, redirect_uris, scopes, created_at)
						VALUES ('oracle', 's', 'oracle', 'urn:ietf:wg:oauth:2.0:oob', 'read', ?)`,
            world.now,
          );
          sql.exec("DELETE FROM oauth_tokens WHERE client_id = 'oracle'");
          for (const x of locals) {
            sql.exec(
              `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, created_at, epoch)
							VALUES (?, 'access', 'oracle', ?, 'read', ?,
								(SELECT credential_epoch FROM local_accounts WHERE account_id = ?))`,
              `oracle-${x}`,
              accountId(x),
              world.now,
              accountId(x),
            );
          }
          const answers: string[] = [];
          for (const list of SETTINGS) {
            for (const rationale of SETTINGS) {
              sql.exec(
                "DELETE FROM instance_settings WHERE name IN ('show_domain_blocks', 'show_domain_blocks_rationale')",
              );
              for (const [settingName, value] of [
                ["show_domain_blocks", list],
                ["show_domain_blocks_rationale", rationale],
              ] as const) {
                if (value !== null) {
                  sql.exec("INSERT INTO instance_settings (name, value) VALUES (?, ?)", settingName, value);
                }
              }
              for (const viewer of [null, ...locals]) {
                const credential =
                  viewer === null ? null : { tokenHash: `oracle-${viewer}`, scope: null, now: Date.parse(world.now) };
                const result = publicDomainBlocks.run(sql, { credential });
                const shown =
                  result.status !== "ok"
                    ? result.status === "suspended"
                      ? "refused"
                      : result.status
                    : result.value === null
                      ? "hidden"
                      : result.value.map((b) => `${b.domain}${b.comment === null ? "" : " +"}`).join(",");
                answers.push(`${list}/${rationale} ${name(world, viewer)}: ${shown}`);
              }
            }
          }
          return answers;
        });
        const model = new PolicyModel(world);
        const expected = SETTINGS.flatMap((list) =>
          SETTINGS.flatMap((rationale) =>
            [null, ...locals].map((viewer) => {
              const result = model.publicDomainBlocks(viewer, list, rationale);
              const shown =
                typeof result === "string"
                  ? result
                  : result.map((b) => `${b.domain}${b.comment ? " +" : ""}`).join(",");
              return `${list}/${rationale} ${name(world, viewer)}: ${shown}`;
            }),
          ),
        );
        expect(actual).toEqual(expected);
      }),
      runs(CASES / 3),
    );
  });

  // R1's account reads (accounts.ts): getAccount finds each account by id, getAccounts lists those it finds, and
  // relationships, for every local viewer that can hold a token, list each account with and without with_suspended.
  it("the account read endpoints agree with the model", async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, async (world) => {
        const ids = accounts(world).map(accountId);
        const viewersWithTokens = listViewers(world).filter(
          (v): v is number => v !== null && world.accounts[v]?.suspended !== true,
        );
        const actual = await runInDurableObject(store, (_instance, state) => {
          const sql = state.storage.sql;
          writeWorld(sql, world);
          const named = namer(world);
          const present = { origin: "https://kopje.test" };
          sql.exec(
            `INSERT OR REPLACE INTO oauth_clients (id, secret, name, redirect_uris, scopes, created_at)
						VALUES ('oracle', 's', 'oracle', 'urn:ietf:wg:oauth:2.0:oob', 'read', ?)`,
            world.now,
          );
          sql.exec("DELETE FROM oauth_tokens WHERE client_id = 'oracle'");
          const answers: string[] = [];
          for (const id of ids) {
            const found = getAccount.run(sql, { id, present, credential: null });
            if (found.status === "ok" && found.value !== null) {
              answers.push(`found ${named(id)}`);
            }
          }
          const listed = getAccounts.run(sql, { ids, present, credential: null });
          for (const account of listed.status === "ok" ? listed.value : []) {
            answers.push(`listed ${named(account.id)}`);
          }
          for (const viewer of viewersWithTokens) {
            sql.exec(
              `INSERT INTO oauth_tokens (token_hash, kind, client_id, account_id, scopes, created_at, epoch)
							VALUES (?, 'access', 'oracle', ?, 'read', ?,
								(SELECT credential_epoch FROM local_accounts WHERE account_id = ?))`,
              `oracle-${viewer}`,
              accountId(viewer),
              world.now,
              accountId(viewer),
            );
            const credential = {
              tokenHash: `oracle-${viewer}`,
              scope: "read:follows" as const,
              now: Date.parse(world.now),
            };
            for (const withSuspended of [false, true]) {
              const result = relationships.run(sql, { credential, ids, withSuspended });
              if (result.status !== "ok") {
                throw new Error(`relationships refused ${name(world, viewer)}: ${result.status}`);
              }
              for (const relationship of result.value) {
                answers.push(`related ${withSuspended} ${name(world, viewer)} ${named(relationship.id)}`);
              }
            }
          }
          return answers;
        });
        const model = new PolicyModel(world);
        const found = accounts(world).filter((x) => model.accountFound(x));
        const expected = [
          ...found.map((x) => `found ${name(world, x)}`),
          ...found.map((x) => `listed ${name(world, x)}`),
          ...viewersWithTokens.flatMap((viewer) =>
            [false, true].flatMap((withSuspended) =>
              accounts(world)
                .filter((x) => model.relationshipListed(x, withSuspended))
                .map((x) => `related ${withSuspended} ${name(world, viewer)} ${name(world, x)}`),
            ),
          ),
        ];
        expect(actual).toEqual(expected);
      }),
      runs(CASES / 3),
    );
  });
});

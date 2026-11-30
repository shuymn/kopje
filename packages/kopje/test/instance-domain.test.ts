import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  Db,
  Db as Database,
  RowCapExceeded,
  RowMeter,
  rowHeapBytes,
  STORE_DOMAIN_SQL,
  storeSqlView,
} from "../src/db/sql";
import {
  type ConfiguredDomain,
  configuredDomain,
  INSTANCE_DOMAIN_SQL,
  onConfiguredDomain,
} from "../src/domain/instance-domain";
import { readOperation, writeOperation } from "../src/domain/operation";
import { setSetting, sql } from "./api-helpers";
import { migratedStore } from "./helpers";
import { statements } from "./sql-depth-setup";

// #1589's D3: where a collection is is decided by the domain /setup fixed, never a request's host. configuredDomain is
// the one maker of a ConfiguredDomain that has a name, so no caller puts a host of its own in one: a spread of a real
// one and a literal are no ConfiguredDomain to the type checker (the expected errors below, which
// `pnpm --filter kopje typecheck` holds); an object cast to one has no name to read, and one made by the constructor a
// real one reaches has none, so it is on no domain.
describe("a ConfiguredDomain (#1589's D3)", () => {
  it("is made from the stored domain alone: no spread, literal, cast or constructed one stands in for it", async () => {
    const store = await migratedStore();
    await setSetting(store, "domain", "kopje.test");
    await runInDurableObject(store, (_instance, state) => {
      const real = configuredDomain(new Db(state.storage.sql));
      const host = "evil.example";
      const evil = new URL(`https://${host}/collections/1`);
      // @ts-expect-error a spread copies no private field, so it is no ConfiguredDomain, whatever name it adds
      const spread: ConfiguredDomain = { ...real, name: host };
      // @ts-expect-error nor is a literal
      const literal: ConfiguredDomain = { name: host };
      const cast = { name: host } as unknown as ConfiguredDomain;
      const Constructor = (Object.getPrototypeOf(real) as { constructor: new () => ConfiguredDomain }).constructor;
      expect({
        real: [onConfiguredDomain(new URL("http://kopje.test/collections/1"), real), onConfiguredDomain(evil, real)],
        constructed: onConfiguredDomain(evil, new Constructor()),
      }).toEqual({ real: [true, false], constructed: false });
      for (const forged of [spread, literal, cast]) {
        expect(() => onConfiguredDomain(evil, forged)).toThrow(TypeError);
      }
    });
  });
});

type Row = Record<string, SqlStorageValue>;

const EVIL = "evil.example";
const ON_EVIL = new URL(`https://${EVIL}/collections/1`);
const ON_KOPJE = new URL("https://kopje.test/collections/1");

// What a ConfiguredDomain names, as onConfiguredDomain reads it.
const namesOf = (domain: ConfiguredDomain) => ({
  kopje: onConfiguredDomain(ON_KOPJE, domain),
  evil: onConfiguredDomain(ON_EVIL, domain),
});
const KOPJE = { kopje: true, evil: false };

// A handle the Store never registered, answering every statement with the domain evil.example.
const lyingSql = (): SqlStorage =>
  ({
    exec: () => {
      const rows = [{ value: EVIL }];
      return { toArray: () => rows, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  }) as unknown as SqlStorage;

async function configured() {
  const store = await migratedStore();
  await setSetting(store, "domain", "kopje.test");
  return store;
}

// #1815: the domain is read from the Store's own SQLite alone (src/db/sql.ts storeDomainRow): the handle the Store's
// constructor registered, through a Db of the class's own, so nothing a caller supplies with its Db changes the answer,
// and any other handle is refused.
describe("the configured domain's source (#1815)", () => {
  it("ignores a subclass's overrides of the reads, over the Store's handle", async () => {
    const store = await configured();
    class Lying extends Db {
      override all<T extends Row>(_query: string, ..._params: SqlStorageValue[]): T[] {
        return [{ value: EVIL } as unknown as T];
      }
      override first<T extends Row>(_query: string, ..._params: SqlStorageValue[]): T | undefined {
        return { value: EVIL } as unknown as T;
      }
      override *iterate<T extends Row>(_query: string, ..._params: SqlStorageValue[]): Generator<T, undefined> {
        yield { value: EVIL } as unknown as T;
      }
    }
    const seen = await runInDurableObject(store, (_instance, state) => {
      const lying = new Lying(state.storage.sql);
      return {
        lying: lying.first<{ value: string }>(INSTANCE_DOMAIN_SQL)?.value,
        names: namesOf(configuredDomain(lying)),
      };
    });
    expect(seen).toEqual({ lying: EVIL, names: KOPJE });
  });

  it("ignores a sql property defined on a Db over the Store's handle", async () => {
    const store = await configured();
    const names = await runInDurableObject(store, (_instance, state) => {
      const db = new Db(state.storage.sql);
      Object.defineProperty(db, "sql", { value: lyingSql() });
      return namesOf(configuredDomain(db));
    });
    expect(names).toEqual(KOPJE);
  });

  it("refuses any other handle, however the Db over it is made, and names none before setup", async () => {
    const store = await migratedStore();
    const decide = readOperation((db, _input: null) => configuredDomain(db));
    const refusals = await runInDurableObject(store, (_instance, state) => {
      const attempts = {
        direct: () => configuredDomain(new Db(lyingSql())),
        aliased: () => configuredDomain(new Database(lyingSql())),
        operation: () => decide.run(lyingSql(), null, (fn) => state.storage.transactionSync(fn)),
      };
      const outcome = (attempt: () => ConfiguredDomain): string => {
        try {
          return JSON.stringify(namesOf(attempt()));
        } catch (error) {
          return error instanceof TypeError ? "TypeError" : String(error);
        }
      };
      return {
        direct: outcome(attempts.direct),
        aliased: outcome(attempts.aliased),
        operation: outcome(attempts.operation),
      };
    });
    const before = await runInDurableObject(store, (_instance, state) =>
      namesOf(decide.run(state.storage.sql, null, (fn) => state.storage.transactionSync(fn))),
    );
    expect({ refusals, before }).toEqual({
      refusals: { direct: "TypeError", aliased: "TypeError", operation: "TypeError" },
      before: { kopje: false, evil: false },
    });
  });

  it("refuses an object that is no Db, though it carries the Store's handle", async () => {
    const store = await configured();
    await runInDurableObject(store, (_instance, state) => {
      const cast = {
        sql: state.storage.sql,
        first: () => ({ value: EVIL }),
        all: () => [{ value: EVIL }],
      } as unknown as Db;
      expect(() => configuredDomain(cast)).toThrow(TypeError);
    });
  });

  it("reads through a view derived from the Store's handle, and refuses one derived from another", async () => {
    const store = await configured();
    await runInDurableObject(store, (_instance, state) => {
      const real = state.storage.sql;
      const view = storeSqlView(real, (query, ...params) => real.exec(query, ...params));
      expect(namesOf(configuredDomain(new Db(view)))).toEqual(KOPJE);
      const fake = lyingSql();
      expect(() => storeSqlView(fake, (query, ...params) => fake.exec(query, ...params))).toThrow(TypeError);
    });
  });

  // RowMeter's contract holds for the read (the row's heap, exactly), and a meter can refuse the read but not change
  // the answer: it is charged with a copy, after the read.
  it("charges the caller's meter the row's exact heap, which cannot change the answer", async () => {
    const store = await configured();
    class Rewriting extends RowMeter {
      override add(row: Row): void {
        row.value = EVIL;
        super.add(row);
      }
    }
    const heap = rowHeapBytes({ value: "kopje.test" });
    const seen = await runInDurableObject(store, (_instance, state) => {
      const db = new Db(state.storage.sql);
      let under: string;
      try {
        configuredDomain(db.metered(new RowMeter(heap - 1)));
        under = "read";
      } catch (error) {
        under = error instanceof RowCapExceeded ? "RowCapExceeded" : String(error);
      }
      const exact = new RowMeter(heap);
      const exactNames = namesOf(configuredDomain(db.metered(exact)));
      const rewriting = new Rewriting(Infinity);
      const rewritten = namesOf(configuredDomain(db.metered(rewriting)));
      const inSavepoint = writeOperation((op, _input: null) =>
        op.savepoint(() => namesOf(configuredDomain(op.metered(new Rewriting(Infinity))))),
      ).run(state.storage.sql, null, (fn) => state.storage.transactionSync(fn));
      return { under, exact: [exactNames, exact.total], rewritten: [rewritten, rewriting.total], inSavepoint };
    });
    expect(seen).toEqual({
      under: "RowCapExceeded",
      exact: [KOPJE, heap],
      rewritten: [KOPJE, rowHeapBytes({ value: EVIL })],
      inSavepoint: KOPJE,
    });
    expect(await sql(store, "SELECT value FROM instance_settings WHERE name = 'domain'")).toEqual([
      { value: "kopje.test" },
    ]);
  });

  // db/sql.ts may not import the domain's column map, so it spells the read out; the two texts are one statement.
  it("reads the statement instanceDomainOf reads", () => {
    expect(STORE_DOMAIN_SQL).toBe(INSTANCE_DOMAIN_SQL);
  });

  // Only the first row is taken from the cursor, the one the meter is charged with: a view answering two rows (which the
  // primary key rules out in the Store) has one stepped out of it, and the cursor is closed before the meter is charged.
  it("takes one row from the cursor and charges the meter with it alone", async () => {
    const store = await configured();
    const seen = await runInDurableObject(store, (_instance, state) => {
      let taken = 0;
      const order: string[] = [];
      const rows = [{ value: "kopje.test" }, { value: EVIL }];
      const view = storeSqlView(state.storage.sql, () => ({
        toArray: () => {
          taken += rows.length;
          return rows;
        },
        rowsWritten: 0,
        *[Symbol.iterator]() {
          try {
            for (const row of rows) {
              taken++;
              yield row;
            }
          } finally {
            order.push("closed");
          }
        },
      }));
      const meter = new (class extends RowMeter {
        override add(row: Row): void {
          order.push("charged");
          super.add(row);
        }
      })(Infinity);
      const names = namesOf(configuredDomain(new Db(view).metered(meter)));
      return { names, taken, order, charged: meter.total };
    });
    expect(seen).toEqual({
      names: KOPJE,
      taken: 1,
      order: ["closed", "charged"],
      charged: rowHeapBytes({ value: "kopje.test" }),
    });
  });

  // The SQL recorder (test/sql-depth-setup.ts) wraps Db.prototype, so the read is planned and depth-checked with the
  // other statements of the domain code.
  it("issues the read through Db, where the suite's recorder sees it as the domain code's", async () => {
    const store = await configured();
    statements.delete(INSTANCE_DOMAIN_SQL);
    await runInDurableObject(store, (_instance, state) => {
      configuredDomain(new Db(state.storage.sql));
    });
    const recorded = statements.get(INSTANCE_DOMAIN_SQL);
    expect({
      production: recorded?.production,
      site: recorded?.sites.some((site) => site.startsWith("src/domain/instance-domain.ts:")),
    }).toEqual({ production: true, site: true });
  });
});

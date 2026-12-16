import { DurableObject } from "cloudflare:workers";

import initSql from "../../migrations/0001_init.sql";
import { PACKAGE_VERSION } from "../platform/package-version";

// CoreStore: the single SQLite-backed Durable Object for relational persistence and synchronous transactions.
// Responsibilities: schema initialization in blockConcurrencyWhile and fast normalized-row transactions.
// Non-responsibilities: NO WebSockets, NO Mastodon JSON presentation, NO outbound HTTP fetch, NO job polling loops.

const MIGRATIONS: readonly { readonly name: string; readonly sql: string }[] = [{ name: "0001_init", sql: initSql }];

export type StoreHealth = {
  readonly ok: true;
  readonly version: string;
  readonly schema: {
    readonly status: "current";
    readonly applied: string[];
  };
  readonly databaseSize: number;
};

export class CoreStore extends DurableObject<Env> {
  readonly #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(() => {
      this.#migrate();
      return Promise.resolve();
    });
  }

  #migrate(): void {
    this.#sql.exec("PRAGMA foreign_keys = ON");
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        name TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      ) STRICT
    `);
    const applied = new Set(
      this.#sql
        .exec<{ name: string }>("SELECT name FROM _migrations ORDER BY name")
        .toArray()
        .map((row) => row.name),
    );
    const now = Date.now();
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.name)) {
        continue;
      }
      this.ctx.storage.transactionSync(() => {
        this.#sql.exec(migration.sql);
        this.#sql.exec("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)", migration.name, now);
      });
    }
  }

  protected tx<T>(fn: (sql: SqlStorage) => T): T {
    return this.ctx.storage.transactionSync(() => fn(this.#sql));
  }

  health(): StoreHealth {
    const applied = this.#sql
      .exec<{ name: string }>("SELECT name FROM _migrations ORDER BY name")
      .toArray()
      .map((row) => row.name);
    return {
      ok: true,
      version: PACKAGE_VERSION,
      schema: { status: "current", applied },
      databaseSize: this.#sql.databaseSize,
    };
  }

  version(): { version: string } {
    return { version: PACKAGE_VERSION };
  }
}

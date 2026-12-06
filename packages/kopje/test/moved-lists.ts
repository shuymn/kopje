import { runInDurableObject } from "cloudflare:test";

import { Db } from "../src/db/sql";
import { purgeBatch } from "../src/domain/inbox";
import { DOMAIN_BYTES } from "../src/platform/identity-bounds";
import type { StoreStub } from "../src/platform/store-client";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { remoteAccount } from "./status-helpers";

export const DANGLING = "999999999999999999";

export const OVERLONG_DOMAIN = `${"d".repeat(DOMAIN_BYTES - 4)}.test`;

export function seedNumberedAccounts(
  store: StoreStub,
  base: string,
  count: number,
  username: string,
  domain: string,
): Promise<unknown> {
  return sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
		INSERT INTO accounts (id, uri, username, domain, search_text)
		SELECT CAST(CAST(?1 AS INTEGER) + i AS TEXT), 'https://' || ?4 || '/users/' || ?3 || i, ?3 || printf('%06d', i),
			?4, ?3 || printf('%06d', i) || '@' || ?4
		FROM n`,
    base,
    count,
    username,
    domain,
  );
}

export function moveTo(store: StoreStub, source: string, target: string | null): Promise<unknown> {
  return sql(store, "UPDATE accounts SET moved_to_account_id = ? WHERE id = ?", target, source);
}

export function overlongTarget(store: StoreStub, username = "far"): Promise<string> {
  return remoteAccount(store, username, OVERLONG_DOMAIN);
}

export type TargetKind =
  | "available"
  | "local"
  | "suspended"
  | "domain-suspended"
  | "deleting"
  | "dangling"
  | "overlong";

export const SHOWN_TARGETS: readonly TargetKind[] = ["available", "local", "suspended", "domain-suspended", "deleting"];
export const UNSHOWN_TARGETS: readonly TargetKind[] = ["dangling", "overlong"];

export async function targetOf(store: StoreStub, kind: TargetKind, local: string, n: number): Promise<string> {
  switch (kind) {
    case "local":
      return local;
    case "dangling":
      return DANGLING;
    case "overlong":
      return overlongTarget(store, `far${n}`);
    default: {
      const id = await remoteAccount(store, `target${n}`, kind === "domain-suspended" ? "gone.example" : "to.example");
      if (kind === "suspended") {
        await sql(
          store,
          "UPDATE accounts SET suspended_at = '2026-01-01', suspension_source = 'account' WHERE id = ?",
          id,
        );
      } else if (kind === "domain-suspended") {
        await sql(
          store,
          `INSERT INTO instance_domain_blocks (domain, severity, created_at, updated_at)
					VALUES ('gone.example', 'suspend', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
					ON CONFLICT DO NOTHING`,
        );
      } else if (kind === "deleting") {
        await sql(store, "UPDATE accounts SET deleted_at = '2026-01-01' WHERE id = ?", id);
      }
      return id;
    }
  }
}

export async function purge(store: StoreStub, id: string): Promise<void> {
  const [row] = await sql<{ uri: string }>(store, "SELECT uri FROM accounts WHERE id = ?", id);
  await runInDurableObject(store, (_instance, state) => {
    for (
      let i = 0;
      i < 100 && state.storage.transactionSync(() => purgeBatch(new Db(state.storage.sql), row!.uri, NOW));
      i++
    ) {
      // Each batch continues the purge.
    }
  });
}

import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import { type DeletedStatus, deleteSigning } from "../src/domain/activities";
import type { UserCredential } from "../src/domain/auth";
import { deleteStatusBatch, PURGE_BATCH } from "../src/domain/inbox";
import { prepareDelete } from "../src/domain/statuses";
import { signAsAuthor } from "../src/federation/ld-sign";
import type { StoreStub } from "../src/platform/store-client";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { LEGACY_EMPTY_KEK } from "./federation-helpers";
import { writtenBy } from "./inbox-store-helpers";

export function signedActivity(deleted: Pick<DeletedStatus, "uri" | "actorUri" | "visibility">) {
  const signing = deleteSigning(deleted);
  if (signing.kind !== "signed") {
    throw new Error(`not signed: ${signing.kind}`);
  }
  return signing.activity;
}

export async function deleteSignature(
  store: StoreStub,
  credential: UserCredential,
  id: string,
): Promise<Record<string, unknown> | null> {
  const prepared = await runInDurableObject(store, (_instance, state) =>
    prepareDelete.run(state.storage.sql, { credential, id }),
  );
  const sign = prepared.status === "ok" && prepared.value.status === "ok" ? prepared.value.value.sign : null;
  // seedAccount's accounts hold no usable key and borrow this one.
  const key = { privkey: LEGACY_EMPTY_KEK.privkey, salt: LEGACY_EMPTY_KEK.salt, pubkey: LEGACY_EMPTY_KEK.pubkey };
  return sign === null ? null : signAsAuthor(LEGACY_EMPTY_KEK.kek, { ...sign, key });
}

// A signature of the form signAsAuthor writes that no key made.
export function unprovenDeleteSignature(
  sql: SqlStorage,
  credential: UserCredential,
  id: string,
): Record<string, unknown> | null {
  const prepared = prepareDelete.run(sql, { credential, id });
  const sign = prepared.status === "ok" && prepared.value.status === "ok" ? prepared.value.value.sign : null;
  return sign === null
    ? null
    : {
        ...sign.activity,
        signature: {
          "@context": "https://w3id.org/security/v1",
          creator: sign.keyId,
          created: new Date(NOW).toISOString(),
          type: "RsaSignature2017",
          signatureValue: "A".repeat(684),
        },
      };
}

export async function batch(store: StoreStub, statusId: string): Promise<{ wrote: number; more: boolean }> {
  const { result, rows } = await writtenBy(store, (db) => deleteStatusBatch(db, statusId, NOW));
  return { wrote: rows, more: result };
}

export async function batches(
  store: StoreStub,
  statusId: string,
  between?: (n: number) => Promise<void>,
): Promise<number> {
  for (let n = 1; n <= 1000; n++) {
    const { wrote, more } = await batch(store, statusId);
    expect(wrote, `batch ${n}`).toBeLessThanOrEqual(PURGE_BATCH);
    if (!more) {
      return n;
    }
    await between?.(n);
  }
  throw new Error("the job did not end");
}

export async function remoteAccountsAt(store: StoreStub, digit: string, prefix: string, n: number): Promise<string[]> {
  await sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO accounts (id, uri, username, domain, inbox_url, shared_inbox_url)
		SELECT ?2 || printf('%017d', i), 'https://' || ?3 || i || '.example/users/u', 'u', ?3 || i || '.example',
			'https://' || ?3 || i || '.example/users/u/inbox', 'https://' || ?3 || i || '.example/inbox' FROM n`,
    n,
    digit,
    prefix,
  );
  return Array.from({ length: n }, (_, i) => `${digit}${String(i + 1).padStart(17, "0")}`);
}

export async function retractionInboxes(store: StoreStub, uri: string, type: "Delete" | "Undo"): Promise<Set<string>> {
  const rows = await sql<{ inbox: string }>(
    store,
    `SELECT d.inbox_url AS inbox FROM outbound_activities o JOIN deliveries d ON d.activity_id = o.id
		WHERE o.object_uri = ?1 AND json_extract(o.body, '$.activity.type') = ?2
		UNION SELECT json_extract(t.value, '$.inbox') FROM outbound_activities o
			JOIN outbound_targets c ON c.activity_id = o.id, json_each(c.targets) t
		WHERE o.object_uri = ?1 AND json_extract(o.body, '$.activity.type') = ?2 AND t.key >= c.next`,
    uri,
    type,
  );
  return new Set(rows.map((row) => row.inbox));
}

// Only an import holds a staging retraction with no row; superseding one writes three rows.
export async function seedStagingRetractions(
  store: StoreStub,
  count: number,
  signer: string,
  object: string,
  type: "Delete" | "Undo",
): Promise<void> {
  await sql(
    store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO outbound_activities (account_id, body, object_uri, retracts, staged, created_at)
		SELECT ?2, json_object('activity', json_object('type', ?4, 'id', 'x' || i), 'audience',
			json_object('followers', json('true'), 'accounts', json('[]'))), ?3, 1, '', 0 FROM n`,
    count,
    signer,
    object,
    type,
  );
  await sql(
    store,
    `INSERT INTO retraction_stagings (activity_id, follow_bound, phase)
		SELECT id, 0, 'followers' FROM outbound_activities WHERE object_uri = ? AND retracts = 1 AND staged = ''`,
    object,
  );
  await sql(
    store,
    `UPDATE outbound_activities SET staged = (SELECT CAST(h.id AS TEXT) FROM retraction_stagings h
			WHERE h.activity_id = outbound_activities.id) WHERE object_uri = ? AND retracts = 1 AND staged = ''`,
    object,
  );
}

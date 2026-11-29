import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import {
  createInstanceDomainBlock,
  deleteInstanceDomainBlock,
  type InstanceDomainBlock,
  type Severity,
  updateInstanceDomainBlock,
} from "../src/domain/instance-domain-blocks";
import type { StoreStub } from "../src/platform/store-client";
import { NOW } from "./app-helpers";

// Instance domain blocks through their Store operations (src/domain/instance-domain-blocks.ts): no route creates one
// before the admin API serves them.

const FIELDS = {
  rejectMedia: false,
  rejectReports: false,
  obfuscate: false,
  privateComment: null,
  publicComment: null,
};

type Flags = { rejectMedia?: boolean; rejectReports?: boolean };

// Creates a block of `domain` in a Store's SQLite (inside runInDurableObject); fails the test if it is refused.
export function blockDomainIn(
  sql: SqlStorage,
  domain: string,
  severity: Severity = "suspend",
  flags: Flags = {},
): InstanceDomainBlock {
  const result = createInstanceDomainBlock.run(sql, { ...FIELDS, ...flags, domain, severity, now: NOW });
  if (!result.ok) {
    throw new Error(`block of ${domain} refused: ${result.error}`);
  }
  return result.block;
}

export function blockDomain(store: StoreStub, domain: string, severity: Severity = "suspend", flags: Flags = {}) {
  return runInDurableObject(store, (_instance, state) => blockDomainIn(state.storage.sql, domain, severity, flags));
}

// Sets a block's reject_media, its other fields kept.
export async function setRejectMedia(store: StoreStub, id: string, rejectMedia: boolean): Promise<void> {
  const updated = await runInDurableObject(store, (_instance, state) =>
    updateInstanceDomainBlock.run(state.storage.sql, { id, rejectMedia, now: NOW }),
  );
  expect(updated?.reject_media).toBe(rejectMedia);
}

export async function setSeverity(store: StoreStub, id: string, severity: Severity): Promise<void> {
  const updated = await runInDurableObject(store, (_instance, state) =>
    updateInstanceDomainBlock.run(state.storage.sql, { ...FIELDS, id, severity, now: NOW }),
  );
  expect(updated?.severity).toBe(severity);
}

export async function unblockDomain(store: StoreStub, id: string): Promise<void> {
  const deleted = await runInDurableObject(store, (_instance, state) =>
    deleteInstanceDomainBlock.run(state.storage.sql, { id }),
  );
  expect(deleted?.id).toBe(id);
}

// Prefixes every remote account's stored domain and actor id's host with `labels` labels, its suffixes kept: an
// eight-label key gets 40 when `labels` is 32. A block's walk reads such a key from its last MAX_BLOCK_LABELS labels
// (audience.ts ruledSql), so a read that judges the accounts reads the same rows before and after.
export async function lengthenKeys(store: StoreStub, labels = 32): Promise<void> {
  await runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec(
      `UPDATE accounts SET domain = ?1 || domain, uri = 'https://' || ?2 || substr(uri, 9)
			WHERE domain IS NOT NULL AND substr(uri, 1, 8) = 'https://'`,
      "z.".repeat(labels),
      "y.".repeat(labels),
    );
  });
}

// The leading labels of a name of `depth` labels whose last two the caller gives: l1.l2.….l(depth - 2).
export function numberedLabels(depth: number): string {
  return Array.from({ length: depth - 2 }, (_, k) => `l${k + 1}`).join(".");
}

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

const FIELDS = {
  rejectMedia: false,
  rejectReports: false,
  obfuscate: false,
  privateComment: null,
  publicComment: null,
};

type Flags = { rejectMedia?: boolean; rejectReports?: boolean };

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

// A walk reads such a key from its last MAX_BLOCK_LABELS labels, so reads judging the accounts stay the same.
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

export function numberedLabels(depth: number): string {
  return Array.from({ length: depth - 2 }, (_, k) => `l${k + 1}`).join(".");
}

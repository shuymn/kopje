import type { Db } from "../db/sql";
import { railsBlank } from "../platform/rails-blank";
import type { PageQuery } from "./accounts";
import { MAX_BLOCK_LABELS } from "./audience";
import { type Admin, ADMIN_PERMISSION, adminReadOperation, adminWriteOperation } from "./auth";
import { isIntegerKey } from "./ids";
import {
  blockDomainOf,
  blockById,
  blocksPage,
  conflictingBlock,
  createBlock,
  deleteBlock,
  type InstanceDomainBlock,
  type Severity,
  updateBlock,
} from "./instance-domain-blocks";
import { logAction } from "./moderation-log";

// The Mastodon admin API's domain blocks (R37, R38, VIS-29, VIS-30; Api::V1::Admin::DomainBlocksController of Mastodon
// 4.5.11). Departures, each a 422: docs/mastodon-deviations.md.

export const DOMAIN_BLOCKS_LIMIT = 100;
export const MAX_DOMAIN_BLOCKS_LIMIT = 500;
export const MAX_BLOCK_COMMENT = 1_000;

const SEVERITIES: readonly string[] = ["suspend", "noop"] satisfies Severity[];

// A severity sent blank is '' (Mastodon assigns nil, outside the list); a flag sent blank is not sent.
export type BlockRequest = {
  severity?: string | undefined;
  rejectMedia?: boolean | undefined;
  rejectReports?: boolean | undefined;
  obfuscate?: boolean | undefined;
  privateComment?: string | null | undefined;
  publicComment?: string | null | undefined;
};

export type DomainBlockResult =
  | { status: "ok"; block: InstanceDomainBlock }
  | { status: "not_found" }
  | { status: "invalid"; error: string }
  | { status: "exists"; existing: InstanceDomainBlock };

const characters = (text: string) => [...text].length;

// In the order Mastodon's model declares them (the severity enum, then the domain), Kopje's own after them.
function fieldErrors(request: BlockRequest): string[] {
  const errors: string[] = [];
  if (request.severity !== undefined && !SEVERITIES.includes(request.severity)) {
    errors.push("Severity is not included in the list");
  }
  for (const [name, value] of [
    ["Private comment", request.privateComment],
    ["Public comment", request.publicComment],
  ] as const) {
    if (typeof value === "string" && characters(value) > MAX_BLOCK_COMMENT) {
      errors.push(`${name} is too long (maximum is ${MAX_BLOCK_COMMENT} characters)`);
    }
  }
  return errors;
}

const invalid = (errors: string[]): DomainBlockResult => ({
  status: "invalid",
  error: `Validation failed: ${errors.join(", ")}`,
});

function logBlockAction(db: Db, admin: Admin, action: "create" | "update" | "destroy", block: InstanceDomainBlock) {
  logAction(
    db,
    admin,
    action,
    { type: "DomainBlock", id: block.id },
    { domain: block.domain, severity: block.severity },
    admin.now,
  );
}

export const listAdminDomainBlocks = adminReadOperation<{ page: PageQuery }, InstanceDomainBlock[]>(
  ADMIN_PERMISSION.manageFederation,
  (db, { page }) => blocksPage(db, page),
);

export const getAdminDomainBlock = adminReadOperation<{ id: string }, DomainBlockResult>(
  ADMIN_PERMISSION.manageFederation,
  (db, { id }) => found(db, id),
);

// As Mastodon's find reads an id (DATA-6).
function found(db: Db, id: string): DomainBlockResult {
  const block = isIntegerKey(id) ? blockById(db, id) : null;
  return block === null ? { status: "not_found" } : { status: "ok", block };
}

// As Mastodon's create: a conflicting block is answered first (domain_blocks_controller.rb:31-33), then validations.
export const createAdminDomainBlock = adminWriteOperation<BlockRequest & { domain?: string }, DomainBlockResult>(
  ADMIN_PERMISSION.manageFederation,
  (db, request, admin) => {
    const raw = request.domain;
    const named = raw === undefined || railsBlank(raw) ? null : blockDomainOf(raw);
    const severity = request.severity ?? "silence";
    if (named?.ok === true) {
      const existing = conflictingBlock(db, named.domain, {
        severity,
        rejectMedia: request.rejectMedia ?? false,
        rejectReports: request.rejectReports ?? false,
      });
      if (existing !== undefined) {
        return { status: "exists", existing };
      }
    }
    const errors = fieldErrors({ ...request, severity });
    const domainError =
      named === null
        ? "Domain can't be blank"
        : named.ok
          ? null
          : named.error === "invalid-domain"
            ? "Domain is invalid"
            : `Domain has more than ${MAX_BLOCK_LABELS} labels`;
    if (domainError !== null) {
      errors.splice(errors[0] === "Severity is not included in the list" ? 1 : 0, 0, domainError);
    }
    if (errors.length > 0 || named?.ok !== true) {
      return invalid(errors);
    }
    const { domain } = named;
    const created = createBlock(db, {
      domain,
      severity: severity as Severity,
      rejectMedia: request.rejectMedia ?? false,
      rejectReports: request.rejectReports ?? false,
      obfuscate: request.obfuscate ?? false,
      privateComment: request.privateComment ?? null,
      publicComment: request.publicComment ?? null,
      now: admin.now,
    });
    if (!created.ok) {
      return created.error === "exists"
        ? { status: "exists", existing: created.existing }
        : invalid(["Domain is invalid"]);
    }
    logBlockAction(db, admin, "create", created.block);
    return { status: "ok", block: created.block };
  },
);

// Mastodon checks no conflict on update.
export const updateAdminDomainBlock = adminWriteOperation<BlockRequest & { id: string }, DomainBlockResult>(
  ADMIN_PERMISSION.manageFederation,
  (db, request, admin) => {
    const current = found(db, request.id);
    if (current.status !== "ok") {
      return current;
    }
    const errors = fieldErrors(request);
    if (errors.length > 0) {
      return invalid(errors);
    }
    const block = updateBlock(db, {
      id: current.block.id,
      severity: request.severity as Severity | undefined,
      rejectMedia: request.rejectMedia,
      rejectReports: request.rejectReports,
      obfuscate: request.obfuscate,
      privateComment: request.privateComment,
      publicComment: request.publicComment,
      now: admin.now,
    })!;
    logBlockAction(db, admin, "update", block);
    return { status: "ok", block };
  },
);

export const deleteAdminDomainBlock = adminWriteOperation<{ id: string }, DomainBlockResult>(
  ADMIN_PERMISSION.manageFederation,
  (db, { id }, admin) => {
    const block = isIntegerKey(id) ? deleteBlock(db, id) : null;
    if (block === null) {
      return { status: "not_found" };
    }
    logBlockAction(db, admin, "destroy", block);
    return { status: "ok", block };
  },
);

// Permissions Kopje grants with nothing to read (no limited federation, dimensions or sign-in records): `[]`.
export const federationGranted = adminReadOperation<object, true>(ADMIN_PERMISSION.manageFederation, () => true);
export const dashboardGranted = adminReadOperation<object, true>(ADMIN_PERMISSION.viewDashboard, () => true);

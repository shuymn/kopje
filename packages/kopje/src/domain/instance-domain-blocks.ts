import type { Db } from "../db/sql";
import { blockedDomain, DNS_NAME_OCTETS, hostDomain } from "../platform/domain-name";
import { fetchableHref } from "../platform/http-url";
import { sha256Hex } from "../platform/sha256";
import type { PageQuery } from "./accounts";
import { admit, ARRAY_ANSWER_BYTES } from "./answer-budget";
import { domainCoveredSql, hostCoveredSql, hostMediaRejectedSql, MAX_BLOCK_LABELS } from "./audience";
import { authorize, type Authorized, type Credential } from "./auth";
import { FRESH_ATTEMPTS_SQL } from "./job-attempts";
import { readOperation, writeOperation } from "./operation";
import { edgeRangeSql } from "./windows";

// Instance domain blocks (R38, VIS-30; Mastodon's DomainBlock). Each operation commits in one transaction and fetches
// nothing. A host's rule is its longest matching block (audience.ts hostCoveredSql); what a suspend denies:
// docs/visibility.md, "Instance domain blocks". Rules read the live blocks, so a change applies from its commit. A
// change in coverage resets the domain job in its transaction (resetDomainJob), which reconciles the domain marks and
// severs newly covered accounts.

export type Severity = "suspend" | "noop";

export type InstanceDomainBlock = {
  // Read as TEXT and bound back with CAST (DATA-6).
  id: string;
  domain: string;
  severity: Severity;
  reject_media: boolean;
  reject_reports: boolean;
  obfuscate: boolean;
  private_comment: string | null;
  public_comment: string | null;
  created_at: string;
  updated_at: string;
};

export type BlockFields = {
  severity: Severity;
  rejectMedia: boolean;
  rejectReports: boolean;
  obfuscate: boolean;
  privateComment: string | null;
  publicComment: string | null;
};

type BlockRow = Omit<InstanceDomainBlock, "reject_media" | "reject_reports" | "obfuscate"> & {
  reject_media: number;
  reject_reports: number;
  obfuscate: number;
};

const COLUMNS = `CAST(id AS TEXT) AS id, domain, severity, reject_media, reject_reports, obfuscate, private_comment,
	public_comment, created_at, updated_at`;

function present(row: BlockRow): InstanceDomainBlock {
  return {
    ...row,
    reject_media: row.reject_media === 1,
    reject_reports: row.reject_reports === 1,
    obfuscate: row.obfuscate === 1,
  };
}

function labels(domain: string): number {
  return domain.split(".").length;
}

// Mastodon's DomainValidator (domain_validator.rb:4-6, 24-31): shorter than 256 characters, each label 1 to 63.
export const MAX_DOMAIN_LENGTH = 255;
const MAX_LABEL_LENGTH = 63;
// No normalization of a longer trimmed input gives a domain within MAX_DOMAIN_LENGTH.
export const MAX_DOMAIN_INPUT = 1_024;

export type BlockDomain = { ok: true; domain: string } | { ok: false; error: "invalid-domain" | "too-deep" };

// Held to Mastodon's limits (invalid-domain) and to MAX_BLOCK_LABELS labels (too-deep), the bound hostCoveredSql and
// ruleFor rely on.
export function blockDomainOf(raw: string): BlockDomain {
  const trimmed = raw.trim();
  const domain = trimmed.length > MAX_DOMAIN_INPUT ? null : blockedDomain(trimmed);
  if (
    domain === null ||
    domain.length > MAX_DOMAIN_LENGTH ||
    domain.split(".").some((label) => label.length > MAX_LABEL_LENGTH)
  ) {
    return { ok: false, error: "invalid-domain" };
  }
  return labels(domain) > MAX_BLOCK_LABELS ? { ok: false, error: "too-deep" } : { ok: true, domain };
}

// Mastodon's DomainBlock.rule_for. Only suffixes of 2 to MAX_BLOCK_LABELS labels are built: no stored block has more.
function ruleFor(db: Db, domain: string): BlockRow | undefined {
  const tail = domain.split(".").slice(-MAX_BLOCK_LABELS);
  const suffixes = tail.map((_, i) => tail.slice(i).join(".")).filter((suffix) => labels(suffix) >= 2);
  return db.first<BlockRow>(
    `SELECT ${COLUMNS} FROM instance_domain_blocks WHERE domain IN (SELECT value FROM json_each(?))
		ORDER BY length(domain) DESC LIMIT 1`,
    JSON.stringify(suffixes),
  );
}

// DomainBlock.reject_reports? (domain_block.rb:62-64): an inbound Flag from it files nothing. A nearer block without
// reject_reports, a noop included, exempts its subdomains from a parent's.
export function reportsRejected(db: Db, domain: string): boolean {
  return ruleFor(db, domain)?.reject_reports === 1;
}

// Resets remote-suspension.ts's job in the caller's transaction: its walks restart, its follow bound is the newest
// follow, and a failing or parked job is fresh again (RES-5). Lives here because deliveries.ts reads hostCovered and
// remote-suspension.ts imports deliveries.ts.
function resetDomainJob(db: Db): void {
  db.run(
    `INSERT INTO remote_moderation_jobs (kind, subject, mode, follow_bound, phase, cursor)
		VALUES ('domain', '', 'domain', (SELECT coalesce(max(id), 0) FROM follows), 'clear', '')
		ON CONFLICT (kind, subject) DO UPDATE SET follow_bound = excluded.follow_bound, phase = excluded.phase,
			cursor = excluded.cursor, ${FRESH_ATTEMPTS_SQL}`,
  );
}

function transition(db: Db, was: boolean, is: boolean): void {
  if (was !== is) {
    resetDomainJob(db);
  }
}

// DomainBlock#stricter_than? (domain_block.rb:81-87). `severity` is a request's, which may be one Kopje does not store
// (silence, or an unknown value), as Mastodon compares an unsaved block.
export type Strictness = { severity: string; rejectMedia: boolean; rejectReports: boolean };

// Against a stored block (suspend or noop): a suspend is stricter than anything, nothing is stricter than a suspend,
// otherwise the flags decide.
function stricterThan(block: Strictness, other: BlockRow): boolean {
  if (block.severity === "suspend") {
    return true;
  }
  if (other.severity === "suspend" && (block.severity === "silence" || block.severity === "noop")) {
    return false;
  }
  return (block.rejectMedia || other.reject_media === 0) && (block.rejectReports || other.reject_reports === 0);
}

// As Mastodon's create refuses it (domain_blocks_controller.rb:32-33, 58-60): the block of `domain` itself, or one at
// least as strict.
function conflicts(domain: string, block: Strictness, ruling: BlockRow): boolean {
  return ruling.domain === domain || !stricterThan(block, ruling);
}

export function conflictingBlock(db: Db, domain: string, block: Strictness): InstanceDomainBlock | undefined {
  const ruling = ruleFor(db, domain);
  return ruling !== undefined && conflicts(domain, block, ruling) ? present(ruling) : undefined;
}

export type CreateBlockResult =
  | { ok: true; block: InstanceDomainBlock }
  | { ok: false; error: "invalid-domain" | "too-deep" }
  | { ok: false; error: "exists"; existing: InstanceDomainBlock };

export function createBlock(db: Db, input: BlockFields & { domain: string; now: number }): CreateBlockResult {
  const named = blockDomainOf(input.domain);
  if (!named.ok) {
    return named;
  }
  const { domain } = named;
  const ruling = ruleFor(db, domain);
  if (ruling !== undefined && conflicts(domain, input, ruling)) {
    return { ok: false, error: "exists", existing: present(ruling) };
  }
  transition(db, ruling?.severity === "suspend", input.severity === "suspend");
  const at = new Date(input.now).toISOString();
  const row = db.first<BlockRow>(
    `INSERT INTO instance_domain_blocks (domain, severity, reject_media, reject_reports, obfuscate, private_comment,
			public_comment, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
    domain,
    input.severity,
    input.rejectMedia ? 1 : 0,
    input.rejectReports ? 1 : 0,
    input.obfuscate ? 1 : 0,
    input.privateComment,
    input.publicComment,
    at,
    at,
  );
  return { ok: true, block: present(row!) };
}

export const createInstanceDomainBlock = writeOperation(createBlock);

// The domain and omitted fields stay. Null for an unknown id.
export function updateBlock(
  db: Db,
  input: { [K in keyof BlockFields]?: BlockFields[K] | undefined } & { id: string; now: number },
): InstanceDomainBlock | null {
  const before = db.first<BlockRow>(
    `SELECT ${COLUMNS} FROM instance_domain_blocks WHERE id = CAST(? AS INTEGER)`,
    input.id,
  );
  if (before === undefined) {
    return null;
  }
  const severity = input.severity ?? before.severity;
  transition(db, before.severity === "suspend", severity === "suspend");
  const flag = (value: boolean | undefined, stored: number) => (value === undefined ? stored : value ? 1 : 0);
  const row = db.first<BlockRow>(
    `UPDATE instance_domain_blocks SET severity = ?, reject_media = ?, reject_reports = ?, obfuscate = ?,
			private_comment = ?, public_comment = ?, updated_at = ?
		WHERE id = CAST(? AS INTEGER) RETURNING ${COLUMNS}`,
    severity,
    flag(input.rejectMedia, before.reject_media),
    flag(input.rejectReports, before.reject_reports),
    flag(input.obfuscate, before.obfuscate),
    input.privateComment === undefined ? before.private_comment : input.privateComment,
    input.publicComment === undefined ? before.public_comment : input.publicComment,
    new Date(input.now).toISOString(),
    input.id,
  );
  return row === undefined ? null : present(row);
}

export const updateInstanceDomainBlock = writeOperation(updateBlock);

export function deleteBlock(db: Db, id: string): InstanceDomainBlock | null {
  const row = db.first<BlockRow>(
    `DELETE FROM instance_domain_blocks WHERE id = CAST(? AS INTEGER) RETURNING ${COLUMNS}`,
    id,
  );
  if (row === undefined) {
    return null;
  }
  transition(db, row.severity === "suspend", ruleFor(db, row.domain)?.severity === "suspend");
  return present(row);
}

export const deleteInstanceDomainBlock = writeOperation<{ id: string }, InstanceDomainBlock | null>((db, { id }) =>
  deleteBlock(db, id),
);

export function blockById(db: Db, id: string): InstanceDomainBlock | null {
  const row = db.first<BlockRow>(`SELECT ${COLUMNS} FROM instance_domain_blocks WHERE id = CAST(? AS INTEGER)`, id);
  return row === undefined ? null : present(row);
}

// Mastodon's to_a_paginated_by_id (paginable.rb:24-30): newest first below max_id and above since_id, or, given min_id,
// the oldest above it and below max_id (since_id unused), still answered newest first. Direct ranges on the primary
// key.
export function blocksPage(db: Db, page: PageQuery): InstanceDomainBlock[] {
  const ascending = page.minId !== undefined;
  const rows = db.all<BlockRow>(
    `SELECT ${COLUMNS} FROM instance_domain_blocks WHERE ${edgeRangeSql("id", "?1", "?2")}
		ORDER BY instance_domain_blocks.id ${ascending ? "ASC" : "DESC"} LIMIT ?3`,
    page.maxId ?? null,
    (ascending ? page.minId : page.sinceId) ?? null,
    page.limit,
  );
  return (ascending ? rows.toReversed() : rows).map(present);
}

export function hostCovered(db: Db, host: string): boolean {
  return db.first<{ covered: number }>(`SELECT ${hostCoveredSql("?1")} AS covered`, host)?.covered === 1;
}

// The remote media cache enqueues nothing of it (remote-media.ts noteEmojiSnapshot).
export function hostMediaRejected(db: Db, host: string): boolean {
  return db.first<{ rejected: number }>(`SELECT ${hostMediaRejectedSql("?1")} AS rejected`, host)?.rejected === 1;
}

// The Worker reads this before each fetch and makes no request to a covered host (as FetchRemoteActorService).
// Advisory: a block committed between this read and the fetch costs one request, whose result the writes refuse
// (upsertRemoteActor, storeRemoteStatus). The first request after a Store answer that decided the fetch takes the
// verdict from that answer instead (ticketFor).
export const fetchRefused = readOperation<{ host: string }, boolean>((db, { host }) => hostCovered(db, host));

// fetchRefused's verdict for `target`'s host as the loader normalizes it, read in the Store answer that decided the
// fetch (fetchPreparation, and getActorState for a search resolution). The Worker spends it on the next request alone,
// when that request is to this host (federation.ts refusesHost, VIS-30). Null when the loader would refuse the target
// before asking (fetchableHref).
export type PolicyTicket = { host: string; refused: boolean };

export function ticketFor(db: Db, target: string): PolicyTicket | null {
  const href = fetchableHref(target);
  if (href === null) {
    return null;
  }
  const host = hostDomain(href);
  return { host, refused: hostCovered(db, host) };
}

// A DNS name of 253 bytes, and room for a port.
const HOP_HOST_LIMIT = DNS_NAME_OCTETS + ":65535".length;

// For a cron round's web page fetches (federation/web-page.ts admittedHops), as a write, so the Store refuses it in any
// maintenance, read-only included, and during a dump or import (NET-3). A host past its bound is refused.
export const webHopRefused = writeOperation<{ host: string }, boolean>((db, { host }) =>
  typeof host === "string" && host.length <= HOP_HOST_LIMIT ? hostCovered(db, host) : true,
);

// By the actor URI's host or its stored account's domain. Inbound cleanups then need a stored key and fetch nothing
// (R38).
export function actorDomainBlocked(db: Db, uri: string): boolean {
  let host: string;
  try {
    host = hostDomain(uri);
  } catch {
    return false;
  }
  return (
    hostCovered(db, host) ||
    db.first(`SELECT 1 AS x FROM accounts a WHERE a.uri = ? AND ${domainCoveredSql("a")}`, uri) !== undefined
  );
}

// ---- The public block list: GET /api/v1/instance/domain_blocks, Mastodon's Instances::DomainBlocksController

// REST::DomainBlockSerializer: the domain obfuscated when the block says so, the SHA-256 of the stored domain, the
// public comment only when the rationale is shown. At most about 6.4 KB: a MAX_DOMAIN_LENGTH domain, a 64-character
// digest and a MAX_BLOCK_COMMENT comment at up to 6 JSON bytes per character (test/instance-reads.test.ts measures it).
export type PublicDomainBlock = { domain: string; digest: string; severity: "suspend"; comment: string | null };

// DomainBlock#public_domain (domain_block.rb:89-102): with r = length / 4 (integer division), each character at index i
// with r < i < length - r becomes '*', except '.'.
export function publicDomain(domain: string): string {
  const chars = [...domain];
  const visible = Math.floor(chars.length / 4);
  return chars.map((char, i) => (i > visible && i < chars.length - visible && char !== "." ? "*" : char)).join("");
}

// Suspend blocks read per query, in domain order.
const PUBLIC_BLOCK_CHUNK = 500;

// In SQLite's binary order, a chunk at a time from 0049's partial index (named, as availableSql names its sibling),
// each chunk read only once the previous is used up. The index holds suspends only.
function* publicBlocks(db: Db, rationale: boolean): Generator<PublicDomainBlock> {
  let after = "";
  for (;;) {
    const rows = db.all<{ domain: string; obfuscate: number; public_comment: string | null }>(
      `SELECT domain, obfuscate, public_comment FROM instance_domain_blocks INDEXED BY instance_domain_blocks_public
			WHERE severity = 'suspend' AND domain > ?1 ORDER BY domain LIMIT ?2`,
      after,
      PUBLIC_BLOCK_CHUNK,
    );
    for (const row of rows) {
      yield {
        domain: row.obfuscate === 1 ? publicDomain(row.domain) : row.domain,
        digest: sha256Hex(row.domain),
        severity: "suspend",
        comment: rationale ? row.public_comment : null,
      };
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < PUBLIC_BLOCK_CHUNK) {
      return;
    }
    after = last.domain;
  }
}

// VIS-30, as Mastodon serves it: a suspended user's token is refused first (require_not_suspended!, 403), then
// show_domain_blocks decides (absent: disabled): `all` to anyone, `users` to a user's valid token, `disabled` to no one
// (null: Mastodon's empty 404). An unknown token, an expired or stale one of an available user and an app token read as
// anonymous. show_domain_blocks_rationale decides comments alike. RES-3: admitted whole in domain order within
// ARRAY_ANSWER_BYTES, no continuation; rows read are at most the admitted ones and one chunk.
export const publicDomainBlocks = readOperation<
  { credential: Credential | null },
  Authorized<PublicDomainBlock[] | null>
>((db, { credential }) => {
  let user = false;
  if (credential !== null) {
    const auth = authorize(db, credential);
    if (auth.status === "suspended") {
      return auth;
    }
    user = auth.status === "ok" && auth.viewer.accountId !== null;
  }
  const settings = new Map(
    db
      .all<{ name: string; value: string }>(
        "SELECT name, value FROM instance_settings WHERE name IN ('show_domain_blocks', 'show_domain_blocks_rationale')",
      )
      .map((row) => [row.name, row.value]),
  );
  const shown = (name: string) => {
    const value = settings.get(name);
    return value === "all" || (value === "users" && user);
  };
  if (!shown("show_domain_blocks")) {
    return { status: "ok", value: null };
  }
  return {
    status: "ok",
    value: admit(publicBlocks(db, shown("show_domain_blocks_rationale")), ARRAY_ANSWER_BYTES, true).items,
  };
});

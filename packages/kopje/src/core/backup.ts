import * as v from "valibot";

import { REPLIES_POLICIES } from "./lists";
import { API_VISIBILITIES } from "./visibility";

export const BACKUP_FORMAT = "kopje-ndjson";
export const BACKUP_VERSION = 1;
export const BACKUP_CONTENT_TYPE = "application/x-ndjson; charset=utf-8";

const text = v.string();
const optionalText = v.nullable(v.string());
const integer = v.pipe(v.number(), v.safeInteger());
const optionalInteger = v.nullable(integer);
const flag = v.picklist([0, 1]);

const Account = v.strictObject({
  id: text,
  is_local: flag,
  username: text,
  domain: optionalText,
  uri: text,
  url: text,
  inbox_uri: optionalText,
  shared_inbox_uri: optionalText,
  outbox_uri: optionalText,
  followers_uri: optionalText,
  following_uri: optionalText,
  public_key_id: optionalText,
  public_key_pem: optionalText,
  display_name: text,
  bio_raw: text,
  bio_html: text,
  avatar_key: optionalText,
  avatar_remote_url: optionalText,
  avatar_description: text,
  header_key: optionalText,
  header_remote_url: optionalText,
  header_description: text,
  fields_json: text,
  emojis_json: text,
  attribution_domains_json: text,
  locked: flag,
  bot: flag,
  discoverable: flag,
  indexable: flag,
  hide_collections: flag,
  default_privacy: text,
  default_sensitive: flag,
  default_language: optionalText,
  quote_policy: text,
  moved_to_uri: optionalText,
  also_known_as_json: text,
  followers_count: integer,
  following_count: integer,
  statuses_count: integer,
  created_at: integer,
  updated_at: integer,
  fetched_at: optionalInteger,
});

const LocalCredentials = v.strictObject({
  email: text,
  role: text,
  wrapped_privkey: text,
  pubkey_pem: text,
  preferences_json: text,
  markers_json: text,
  domain_blocks_json: text,
  followed_tags_json: text,
  featured_tags_json: text,
  filters_json: text,
});

const Instance = v.strictObject({
  title: text,
  short_description: text,
  extended_description: text,
  contact_email: text,
  privacy_policy_html: text,
  privacy_updated_at: optionalInteger,
  terms_html: text,
  terms_updated_at: optionalInteger,
  terms_effective_date: optionalText,
  rules_json: text,
  custom_emojis_json: text,
  admin_account_id: optionalText,
  instance_wrapped_privkey: optionalText,
  instance_pubkey_pem: optionalText,
  created_at: integer,
  updated_at: integer,
});

const Invitation = v.strictObject({ email: text, username: text, created_at: integer });

const Status = v.strictObject({
  id: text,
  uri: text,
  url: optionalText,
  account_id: text,
  is_local: flag,
  in_reply_to_id: optionalText,
  in_reply_to_account_id: optionalText,
  in_reply_to_uri: optionalText,
  replies_uri: optionalText,
  reblog_of_id: optionalText,
  quote_id: optionalText,
  quote_uri: optionalText,
  quote_state: v.nullable(v.picklist(["pending", "accepted", "rejected", "revoked", "deleted", "unauthorized"])),
  quote_policy: text,
  quote_approval_uri: optionalText,
  quote_request_uri: optionalText,
  content_raw: text,
  content_html: text,
  spoiler_text: text,
  visibility: v.picklist(API_VISIBILITIES),
  sensitive: flag,
  language: optionalText,
  mentions_json: text,
  tags_json: text,
  emojis_json: text,
  edits_json: text,
  poll_json: optionalText,
  card_json: optionalText,
  application_json: optionalText,
  replies_count: integer,
  reblogs_count: integer,
  favourites_count: integer,
  quotes_count: integer,
  created_at: integer,
  edited_at: optionalInteger,
  fetched_at: optionalInteger,
});

const Media = v.strictObject({
  id: text,
  account_id: text,
  status_id: optionalText,
  position: integer,
  type: text,
  mime_type: text,
  storage_key: optionalText,
  preview_key: optionalText,
  remote_url: optionalText,
  preview_remote_url: optionalText,
  state: text,
  description: text,
  blurhash: optionalText,
  meta_json: text,
  created_at: integer,
});

const Follow = v.strictObject({
  follower_id: text,
  target_id: text,
  follow_uri: text,
  state: v.picklist(["pending", "accepted"]),
  created_at: integer,
  updated_at: integer,
});

const AccountRelation = v.strictObject({
  account_id: text,
  target_id: text,
  blocking: flag,
  block_uri: optionalText,
  muting: flag,
  mute_notifications: flag,
  mute_expires_at: optionalInteger,
  endorsed: flag,
  note: text,
  updated_at: integer,
});

const Favourite = v.strictObject({
  id: text,
  account_id: text,
  status_id: text,
  activity_uri: text,
  created_at: integer,
});

const Notification = v.strictObject({
  id: text,
  account_id: text,
  type: text,
  actor_id: text,
  status_id: optionalText,
  dedup_key: text,
  created_at: integer,
});

const StatusFlag = v.strictObject({
  id: text,
  account_id: text,
  status_id: text,
  kind: v.picklist(["bookmark", "pin", "mute"]),
  created_at: integer,
});

const Conversation = v.strictObject({
  id: text,
  account_id: text,
  scope_key: text,
  participant_ids_json: text,
  last_status_id: optionalText,
  unread: flag,
  updated_at: integer,
});

const List = v.strictObject({
  id: text,
  account_id: text,
  title: text,
  replies_policy: v.picklist(REPLIES_POLICIES),
  exclusive: flag,
  member_ids_json: text,
  created_at: integer,
});

const ScheduledStatus = v.strictObject({
  id: text,
  account_id: text,
  scheduled_at: integer,
  params_json: text,
  media_ids_json: text,
  created_at: integer,
});

const row = <Kind extends string, Data extends v.GenericSchema>(kind: Kind, data: Data) =>
  v.strictObject({ kind: v.literal(kind), data });

const ROWS = [
  row("instance", Instance),
  v.strictObject({ kind: v.literal("account"), data: Account, local: v.nullable(LocalCredentials) }),
  row("invitation", Invitation),
  row("status", Status),
  row("media", Media),
  row("follow", Follow),
  row("account_relation", AccountRelation),
  row("favourite", Favourite),
  row("notification", Notification),
  row("status_flag", StatusFlag),
  row("conversation", Conversation),
  row("list", List),
  row("scheduled_status", ScheduledStatus),
] as const;

const Header = v.strictObject({
  kind: v.literal("header"),
  format: v.literal(BACKUP_FORMAT),
  version: v.literal(BACKUP_VERSION),
  domain: text,
  exported_at: integer,
});

const Trailer = v.strictObject({ kind: v.literal("trailer"), counts: v.record(v.string(), integer) });

const Line = v.variant("kind", [Header, ...ROWS, Trailer]);

export type BackupRow = v.InferOutput<(typeof ROWS)[number]>;
export type BackupLine = v.InferOutput<typeof Line>;
export type BackupKind = BackupRow["kind"];
export type BackupCounts = Record<BackupKind, number>;
export type BackupRowOf<Kind extends BackupKind> = Extract<BackupRow, { kind: Kind }>;

export const BACKUP_KINDS: readonly BackupKind[] = ROWS.map((schema) => schema.entries.kind.literal);

export type BackupRefusal = { refused: string };

export type BackupDump = { rows: { [Kind in BackupKind]: BackupRowOf<Kind>[] }; counts: BackupCounts };

export type ImportOutcome = { counts: BackupCounts } | { refused: "occupied" | "invalid"; detail: string };

export function emptyCounts(): BackupCounts {
  return Object.fromEntries(BACKUP_KINDS.map((kind) => [kind, 0])) as BackupCounts;
}

export function encodeLine(line: BackupLine): string {
  return `${JSON.stringify(line)}\n`;
}

export function lineSplitter(): { push: (piece: string) => string[]; rest: () => string } {
  let pending = "";
  return {
    push(piece) {
      const lines = (pending + piece).split("\n");
      pending = lines.pop() ?? "";
      return lines;
    },
    rest: () => pending,
  };
}

function sameCounts(told: Record<string, number>, counted: BackupCounts): boolean {
  const kinds = new Set<string>([...Object.keys(told), ...BACKUP_KINDS]);
  return [...kinds].every((kind) => (told[kind] ?? 0) === ((counted as Record<string, number>)[kind] ?? 0));
}

function recordProblem(record: BackupLine, line: number): string | null {
  if (record.kind === "account" && (record.data.is_local === 1) !== (record.local !== null)) {
    return `Line ${line} is not a valid record: a local account, and no other, has local credentials`;
  }
  if (record.kind === "status" && (record.data.reblog_of_id === null) !== (record.data.url !== null)) {
    return `Line ${line} is not a valid record: every status that is not a boost, and no boost, has a url`;
  }
  return null;
}

export function backupReader() {
  let started = false;
  let ended = false;
  let read = 0;
  const counts = emptyCounts();

  const parsed = (line: string): BackupLine | BackupRefusal => {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return { refused: `Line ${read} is not valid JSON` };
    }
    const result = v.safeParse(Line, json);
    if (result.success) {
      return result.output;
    }
    const [issue] = result.issues;
    const path = v.getDotPath(issue);
    return { refused: `Line ${read} is not a valid record: ${path === null ? "" : `${path}: `}${issue.message}` };
  };

  return {
    counts: () => ({ ...counts }),
    accept(line: string): BackupLine | BackupRefusal {
      read += 1;
      if (ended) {
        return { refused: `Line ${read} follows the trailer` };
      }
      const record = parsed(line);
      if ("refused" in record) {
        return record;
      }
      const problem = recordProblem(record, read);
      if (problem !== null) {
        return { refused: problem };
      }
      if (started === (record.kind === "header")) {
        return { refused: `Line ${read} is out of place: a dump starts with exactly one header` };
      }
      if (record.kind === "header") {
        started = true;
      } else if (record.kind === "trailer") {
        if (!sameCounts(record.counts, counts)) {
          return { refused: "The trailer's counts do not match the records of the dump" };
        }
        ended = true;
      } else {
        counts[record.kind] += 1;
      }
      return record;
    },
    finish(): BackupRefusal | null {
      if (!started) {
        return { refused: "The dump has no header" };
      }
      if (!ended) {
        return { refused: "The dump has no trailer: it is truncated" };
      }
      return counts.instance === 1 ? null : { refused: "A dump holds exactly one instance record" };
    },
  };
}

type LocalRole = { id: string; role: string };

export function backupAdminId(adminAccountId: string | null, locals: readonly LocalRole[]): string | null {
  const named = locals.find((local) => local.id === adminAccountId);
  return (named ?? locals.find((local) => local.role === "owner"))?.id ?? null;
}

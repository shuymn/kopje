import {
  BACKUP_FORMAT,
  BACKUP_KINDS,
  BACKUP_VERSION,
  backupAdminId,
  type BackupDump,
  type BackupKind,
  backupReader,
  type BackupRefusal,
  type BackupRow,
  type BackupRowOf,
  emptyCounts,
  encodeLine,
  type ImportOutcome,
  lineSplitter,
} from "../core/backup";
import { normalizeTag } from "../core/stored";
import { all, insert, one, type Row, update } from "./sql";
import { indexTags } from "./statuses";

type Account = BackupRowOf<"account">;
type Instance = BackupRowOf<"instance">["data"];
type TableKind = Exclude<BackupKind, "instance" | "account">;

// Import order: a table comes after the tables its foreign keys name.
const TABLES: readonly { kind: TableKind; table: string }[] = [
  { kind: "invitation", table: "invitations" },
  { kind: "status", table: "statuses" },
  { kind: "media", table: "media_attachments" },
  { kind: "follow", table: "follows" },
  { kind: "account_relation", table: "account_relations" },
  { kind: "favourite", table: "favourites" },
  { kind: "notification", table: "notifications" },
  { kind: "status_flag", table: "status_flags" },
  { kind: "conversation", table: "conversations" },
  { kind: "list", table: "lists" },
  { kind: "scheduled_status", table: "scheduled_statuses" },
];

export const BACKED_UP_TABLES: readonly string[] = [
  "instance_config",
  "accounts",
  "local_credentials",
  ...TABLES.map(({ table }) => table),
];

const INSTANCE_COLUMNS = `title, short_description, extended_description, contact_email, privacy_policy_html,
  privacy_updated_at, terms_html, terms_updated_at, terms_effective_date, rules_json, custom_emojis_json,
  admin_account_id, instance_wrapped_privkey, instance_pubkey_pem, created_at, updated_at`;

function accountRows(sql: SqlStorage): Account[] {
  type Credentials = NonNullable<Account["local"]> & { account_id: string };
  const credentials = new Map<string, Account["local"]>();
  for (const { account_id, ...local } of all<Credentials>(sql, "SELECT * FROM local_credentials")) {
    credentials.set(account_id, local);
  }
  return all<Account["data"]>(sql, "SELECT * FROM accounts ORDER BY rowid").map((data) => ({
    kind: "account",
    data,
    local: credentials.get(data.id) ?? null,
  }));
}

// Must stay synchronous: an await between the reads would let another request change CoreStore mid-dump.
function dumpLines(sql: SqlStorage, domain: string, now: number): string[] {
  const counts = emptyCounts();
  const lines = [
    encodeLine({ kind: "header", format: BACKUP_FORMAT, version: BACKUP_VERSION, domain, exported_at: now }),
  ];
  const write = (row: BackupRow) => {
    counts[row.kind] += 1;
    lines.push(encodeLine(row));
  };
  write({
    kind: "instance",
    data: one<Instance>(sql, `SELECT ${INSTANCE_COLUMNS} FROM instance_config WHERE id = 1`)!,
  });
  accountRows(sql).forEach(write);
  for (const { kind, table } of TABLES) {
    for (const data of all<Row>(sql, `SELECT * FROM ${table} ORDER BY rowid`)) {
      write({ kind, data } as BackupRow);
    }
  }
  lines.push(encodeLine({ kind: "trailer", counts }));
  return lines;
}

export function dumpStream(sql: SqlStorage, domain: string, now: number): ReadableStream<Uint8Array> {
  return new Blob(dumpLines(sql, domain, now)).stream() as ReadableStream<Uint8Array>;
}

export async function readDump(stream: ReadableStream<Uint8Array>): Promise<BackupDump | BackupRefusal> {
  const splitter = lineSplitter();
  const lines = splitter.push(await new Response(stream).text());
  if (splitter.rest() !== "") {
    lines.push(splitter.rest());
  }
  const reader = backupReader();
  const rows = Object.fromEntries(BACKUP_KINDS.map((kind) => [kind, []])) as unknown as BackupDump["rows"];
  for (const line of lines) {
    const record = reader.accept(line);
    if ("refused" in record) {
      return record;
    }
    if (record.kind !== "header" && record.kind !== "trailer") {
      (rows[record.kind] as BackupRow[]).push(record);
    }
  }
  return reader.finish() ?? { rows, counts: reader.counts() };
}

function isFresh(sql: SqlStorage): boolean {
  const used = ["statuses", "follows", "media_attachments"].some(
    (table) => one(sql, `SELECT 1 AS used FROM ${table} LIMIT 1`) !== null,
  );
  const locals = one<{ n: number }>(sql, "SELECT count(*) AS n FROM accounts WHERE is_local = 1")?.n ?? 0;
  return !used && locals <= 1;
}

function tagNames(tagsJson: string): string[] {
  return (JSON.parse(tagsJson) as { name: string }[]).map((tag) => normalizeTag(tag.name));
}

// Self-referencing foreign keys are linked after every row exists, so dump order and cycles cannot trip them.
function insertStatuses(sql: SqlStorage, statuses: readonly BackupRowOf<"status">[]): void {
  for (const { data } of statuses) {
    insert(sql, "statuses", { ...data, in_reply_to_id: null, reblog_of_id: null, quote_id: null });
  }
  for (const { data } of statuses) {
    const { id, in_reply_to_id, reblog_of_id, quote_id } = data;
    if (in_reply_to_id !== null || reblog_of_id !== null || quote_id !== null) {
      update(sql, "statuses", { in_reply_to_id, reblog_of_id, quote_id }, "id = ?", id);
    }
    indexTags(sql, id, tagNames(data.tags_json));
  }
}

function commitDump(sql: SqlStorage, { rows, counts }: BackupDump): ImportOutcome {
  if (!isFresh(sql)) {
    return { refused: "occupied", detail: "This instance already holds statuses, follows, media or accounts" };
  }
  const instance = rows.instance[0]?.data;
  const locals = rows.account.flatMap(({ data, local }) => (local === null ? [] : [{ id: data.id, role: local.role }]));
  const adminId = backupAdminId(instance?.admin_account_id ?? null, locals);
  if (instance === undefined || adminId === null) {
    return { refused: "invalid", detail: "The dump names no local account as the instance's admin" };
  }
  sql.exec("UPDATE instance_config SET admin_account_id = NULL WHERE id = 1");
  sql.exec("DELETE FROM accounts");
  sql.exec("DELETE FROM invitations");
  for (const { data, local } of rows.account) {
    insert(sql, "accounts", data);
    if (local !== null) {
      insert(sql, "local_credentials", { account_id: data.id, ...local });
    }
  }
  for (const { kind, table } of TABLES) {
    if (kind === "status") {
      insertStatuses(sql, rows.status);
    } else {
      rows[kind].forEach(({ data }) => insert(sql, table, data));
    }
  }
  update(sql, "instance_config", { ...instance, admin_account_id: adminId }, "id = 1");
  return { counts };
}

export function importDump(storage: DurableObjectStorage, dump: BackupDump | BackupRefusal): ImportOutcome {
  if ("refused" in dump) {
    return { refused: "invalid", detail: dump.refused };
  }
  try {
    return storage.transactionSync(() => commitDump(storage.sql, dump));
  } catch (error) {
    return { refused: "invalid", detail: error instanceof Error ? error.message : String(error) };
  }
}

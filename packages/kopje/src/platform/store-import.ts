import { MAX_PROFILE_UPDATES, parseProfileUpdates, PROFILE_UPDATES, SEQUENCE_TABLE, STATE_TABLE } from "./dump-catalog";
import {
  DUMP_FORMAT,
  type DumpHeader,
  DumpParseError,
  type DumpTrailer,
  type MigrationRecord,
  type ParsedStatement,
  parseStatements,
  type TableResult,
  type TableSpec,
  utf8Length,
} from "./dump-format";
import { bindAll, LiteralError, quoteIdentifier, readColumn, textLiteral, valueLiteral } from "./dump-literals";
import { hasRows, type ScannedRow } from "./dump-scan";
import { errorMessage } from "./error-message";
import { LOCAL_USERNAME_SEEK_SQL, localUsernameIsDomain } from "./identity-bounds";
import { MAX_PUSH_BACKLOG } from "./stored-bounds";

// Checks the shape of a header that came from a caller. The catalog and migrations are compared separately.
export function parseHeader(value: unknown): DumpHeader {
  const h = value as Partial<DumpHeader> | null;
  const ok =
    typeof h === "object" &&
    h !== null &&
    h.format === DUMP_FORMAT &&
    typeof h.createdAt === "string" &&
    typeof h.source === "object" &&
    h.source !== null &&
    Array.isArray(h.migrations) &&
    h.migrations.every((m) => typeof m?.name === "string" && typeof m?.checksum === "string") &&
    Array.isArray(h.tables) &&
    h.tables.every((t) => typeof t?.name === "string" && Array.isArray(t?.columns));
  if (!ok) {
    throw new ImportError("invalid-header", `not a kopje dump header of format ${DUMP_FORMAT}`);
  }
  return h as DumpHeader;
}

export function parseTrailer(value: unknown): DumpTrailer {
  const t = value as Partial<DumpTrailer> | null;
  const ok =
    typeof t === "object" &&
    t !== null &&
    Array.isArray(t.tables) &&
    t.tables.every(
      (r) => typeof r?.name === "string" && Number.isSafeInteger(r?.rows) && typeof r?.checksum === "string",
    ) &&
    typeof t.body === "object" &&
    t.body !== null &&
    Number.isSafeInteger(t.body.statements) &&
    Number.isSafeInteger(t.body.bytes) &&
    typeof t.body.sha256 === "string";
  if (!ok) {
    throw new ImportError("invalid-trailer", "not a kopje dump trailer");
  }
  return t as DumpTrailer;
}

// Expected failures of an import step. The code crosses the RPC boundary as part of the result.
export class ImportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportError";
  }
}

function canonicalTable(t: TableSpec): string {
  return JSON.stringify([t.name, t.columns, t.order, t.key, t.deferred]);
}

// A dump may restore fewer kopje_state names than this Store does (a dump from a version before a name was added),
// never one this Store does not.
function onlyWithin(dump: TableSpec["only"], mine: TableSpec["only"]): boolean {
  if (dump === undefined || mine === undefined) {
    return dump === mine;
  }
  return dump.column === mine.column && dump.values.every((value) => mine.values.includes(value));
}

// Returns why the dump's tables differ from this Store's catalog, or null when they are the same.
export function catalogDifference(dump: readonly TableSpec[], target: readonly TableSpec[]): string | null {
  const names = (list: readonly TableSpec[]) => list.map((t) => t.name).join(",");
  if (names(dump) !== names(target)) {
    return `tables differ: dump has [${names(dump)}], this Store has [${names(target)}]`;
  }
  for (const [i, table] of dump.entries()) {
    const mine = target[i];
    if (mine === undefined || canonicalTable(table) !== canonicalTable(mine) || !onlyWithin(table.only, mine.only)) {
      return `table ${table.name} differs from this Store's definition`;
    }
  }
  return null;
}

export function migrationDifference(
  dump: readonly MigrationRecord[],
  applied: readonly MigrationRecord[],
): string | null {
  const text = (list: readonly MigrationRecord[]) => list.map((m) => `${m.name}:${m.checksum}`).join(",");
  return text(dump) === text(applied)
    ? null
    : `dump migrations [${dump.map((m) => m.name).join(",")}] differ from this Store's [${applied.map((m) => m.name).join(",")}]`;
}

// Rows that are configuration of this Store rather than data: they do not make it non-empty.
export type Bootstrap = { table: string; column: string; values: readonly string[] };

// A Store with no rows in any dumped table (kopje_state counts only its dumped names, bootstrap rows not at all).
export function isEmpty(sql: SqlStorage, tables: readonly TableSpec[], bootstrap?: Bootstrap): boolean {
  return tables.every((t) => !hasRows(sql, t, bootstrap?.table === t.name ? bootstrap : undefined));
}

// Link statements are staged under LINK_PREFIX rather than applied with their chunk: a link resizes its row's record,
// which SQLite rewrites whole, so a chunk of short links can rewrite many times its own size. applyStagedLinks applies
// them in steps bounded by the bytes they rewrite.
const LINK_PREFIX = "import_link:";
const LINK_RANGE = `name >= '${LINK_PREFIX}' AND name < 'import_link;'`;
// A link carries only key values (its deferred columns reference primary keys), so a longer one is refused with its
// chunk; this bounds what a step holds in memory per link.
export const MAX_LINK_STATEMENT_BYTES = 64 * 1024;

// The tables of this Store's schema declared AUTOINCREMENT, read from the live schema: SQLite keeps a sqlite_sequence
// row for these only, so a dump's row naming any other table is refused. SQLite does not report the keyword, so it is
// read from each CREATE TABLE, comments left out, where the grammar allows it: right after PRIMARY KEY, its order and
// its conflict clause. A string or a quoted identifier spelling that phrase would be misread; the migrations hold none,
// and the schema is the Store's own (a dump cannot run DDL).
const AUTOINCREMENT = /\bPRIMARY\s+KEY(?:\s+(?:ASC|DESC))?(?:\s+ON\s+CONFLICT\s+\w+)?\s+AUTOINCREMENT\b/i;

export function autoincrementTables(sql: SqlStorage): Set<string> {
  return new Set(
    sql
      .exec<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL",
      )
      .toArray()
      .filter((t) => AUTOINCREMENT.test(t.sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "")))
      .map((t) => t.name),
  );
}

// Executes statements parseStatements matched against this Store's catalog, their literals bound as parameters, which
// keeps the text short (the platform limits a statement to 100 KB) and every storage class exact. `first` is the
// ordinal of the first statement in the body, which names the staged links in body order.
export function applyStatements(sql: SqlStorage, statements: readonly ParsedStatement[], first: number): void {
  const columnLists = new Map<string, string>();
  let sequenced: Set<string> | undefined;
  for (const [index, statement] of statements.entries()) {
    const table = quoteIdentifier(statement.table.name);
    const bound = bind(statement.literals);
    if (statement.kind === "link") {
      if (utf8Length(statement.text) > MAX_LINK_STATEMENT_BYTES) {
        throw new ImportError("link-too-large", `a link may hold at most ${MAX_LINK_STATEMENT_BYTES} bytes`);
      }
      const key = bind(statement.literals.slice(statement.table.deferred.length));
      const exists = sql.exec(`SELECT 1 FROM ${table} WHERE ${keyMatch(statement.table, key.exprs)}`, ...key.params);
      if (exists.toArray().length === 0) {
        throw new ImportError("link-target-missing", `link to a missing ${statement.table.name} row`);
      }
      sql.exec(
        "INSERT INTO kopje_state (name, value) VALUES (?, ?)",
        `${LINK_PREFIX}${String(first + index).padStart(16, "0")}`,
        statement.text,
      );
      continue;
    }
    const name = statement.literals[0] ?? "";
    if (statement.table.name === STATE_TABLE) {
      // The names the dump's header declares, which catalogDifference checked against this Store's.
      if (!(statement.table.only?.values ?? []).some((allowed) => textLiteral(allowed) === name)) {
        throw new ImportError("state-not-allowed", `kopje_state ${name} is not restorable`);
      }
      if (name === textLiteral(PROFILE_UPDATES) && parseProfileUpdates(bound.params[1]) === null) {
        throw new ImportError(
          "state-invalid",
          `kopje_state ${PROFILE_UPDATES} is not a list of at most ${MAX_PROFILE_UPDATES} distinct account ids`,
        );
      }
    }
    if (statement.table.name === SEQUENCE_TABLE) {
      // A counter of a table this Store declares AUTOINCREMENT only, so sqlite_sequence holds one row per such table.
      sequenced ??= new Set([...autoincrementTables(sql)].map(textLiteral));
      if (!sequenced.has(name)) {
        throw new ImportError(
          "sequence-not-allowed",
          `sqlite_sequence ${name} names no AUTOINCREMENT table of this Store`,
        );
      }
      // AUTOINCREMENT inserts above created their own counter rows; the dumped value replaces them.
      const nameBound = bindAll([name]);
      sql.exec(`DELETE FROM ${table} WHERE name = ${nameBound.exprs[0]!}`, ...nameBound.params);
    }
    let columns = columnLists.get(statement.table.name);
    if (columns === undefined) {
      columns = statement.table.columns.map(quoteIdentifier).join(",");
      columnLists.set(statement.table.name, columns);
    }
    sql.exec(`INSERT INTO ${table} (${columns}) VALUES (${bound.exprs.join(",")})`, ...bound.params);
  }
}

// A boost of a boost is refused at verification: no Kopje writer starts such a chain, and a deletion or purge that
// meets one cannot remove it, so its job parks (RES-6). Checked on each statuses row the checksum scan reads, once
// every staged link is applied: one seek per boost.
export class BoostChainCheck {
  constructor(private readonly sql: SqlStorage) {}

  readonly check = (spec: TableSpec, row: ScannedRow): string | null => {
    const at = spec.name === "statuses" ? spec.columns.indexOf("reblog_of_id") : -1;
    const literal = at === -1 ? undefined : row.literals[at];
    if (literal === undefined || literal === "NULL") {
      return null;
    }
    const bound = bind([literal]);
    const chained = this.sql
      .exec(`SELECT 1 AS x FROM statuses WHERE id = ${bound.exprs[0]!} AND reblog_of_id IS NOT NULL`, ...bound.params)
      .toArray();
    return chained.length === 0
      ? null
      : "statuses: a boost of a boost (reblog_of_id names a status that is itself a boost); Kopje stores no boost of a boost, so this dump cannot be restored";
  };
}

// A thumbnail link the Store's writers never leave, refused at verification: a current child whose parent is missing,
// of another account, not local or not video or audio (the insert trigger lets a child come before its parent); or a
// linked child not current but keeping its URL, or never completed. The parent test is media-thumbnails.ts
// thumbnailParentSql, written out here (platform does not import domain). Checked on each media_attachments row the
// checksum scan reads, once every row is in.
export class ThumbnailLinkCheck {
  constructor(private readonly sql: SqlStorage) {}

  readonly check = (spec: TableSpec, row: ScannedRow): string | null => {
    // A Store before 0123 has no link to check.
    const linked = spec.name === "media_attachments" ? row.literals[spec.columns.indexOf("thumbnail_of")] : undefined;
    const literal = row.literals[spec.columns.indexOf("id")];
    if (linked === undefined || linked === "NULL" || literal === undefined) {
      return null;
    }
    const bound = bind([literal]);
    const refused = this.sql
      .exec(
        `SELECT 1 AS x FROM media_attachments c WHERE c.id = ${bound.exprs[0]!} AND c.thumbnail_of IS NOT NULL
				AND CASE WHEN c.gc_at IS NULL THEN NOT EXISTS (SELECT 1 FROM media_attachments p WHERE p.id = c.thumbnail_of
					AND p.account_id = c.account_id AND p.file_token IS NOT NULL AND p.type IN ('video', 'audio'))
				ELSE c.url <> '' OR c.processed IS NOT 1 END`,
        ...bound.params,
      )
      .toArray();
    return refused.length === 0
      ? null
      : `thumbnail-link-invalid: media_attachments ${literal} is a thumbnail whose link Kopje never stores (a current one of no local video or audio upload of its account, or a replaced one that keeps its url or never completed); this dump cannot be restored`;
  };
}

// ID-5: the problem of a local account whose username is `domain` (localUsernameIsDomain), which would hold the
// instance actor's WebFinger handle, or null. One seek of the unique accounts_local_username finds the one candidate;
// the shared rule decides (a username that is not text, which no writer stores, is refused).
export function localUsernameDomainProblem(sql: SqlStorage, domain: string | null): string | null {
  if (domain === null) {
    return null;
  }
  const row = sql.exec<{ id: string; username: SqlStorageValue }>(LOCAL_USERNAME_SEEK_SQL, domain).toArray()[0];
  if (row === undefined || (typeof row.username === "string" && !localUsernameIsDomain(row.username, domain))) {
    return null;
  }
  return `accounts: the username of local account ${row.id} is the instance domain, which is the instance actor's WebFinger handle; rename the account first`;
}

// RES-4: the problem of more pushes than Kopje's writer ever leaves, from the rows verification counted, or null.
export function pushBacklogProblem(results: readonly TableResult[]): string | null {
  const rows = results.find((result) => result.name === "push_deliveries")?.rows ?? 0;
  return rows > MAX_PUSH_BACKLOG
    ? `push-backlog-invalid: push_deliveries holds ${rows} rows, more than MAX_PUSH_BACKLOG (${MAX_PUSH_BACKLOG}) pushes Kopje ever leaves; this dump cannot be restored`
    : null;
}

export function hasStagedLinks(sql: SqlStorage): boolean {
  return (
    sql.exec<{ found: number }>(`SELECT EXISTS (SELECT 1 FROM kopje_state WHERE ${LINK_RANGE}) AS found`).one()
      .found === 1
  );
}

// Applies staged links in body order, at most maxLinks, and stops once the rows they rewrote reach maxBytes (one link
// always goes in, so a single large row still makes progress). Links are read one at a time, so a step holds one
// staged link in memory whatever the budget. Returns whether staged links remain.
export function applyStagedLinks(
  sql: SqlStorage,
  tables: readonly TableSpec[],
  maxBytes: number,
  maxLinks: number,
): boolean {
  let rewritten = 0;
  let last: string | null = null;
  for (let applied = 0; applied < maxLinks && rewritten < maxBytes; applied++) {
    const next = nextStagedLink(sql, last);
    if (next === null) {
      break;
    }
    const { name, value } = next;
    let statement;
    try {
      statement = parseStatements(`${value}\n`, tables)[0];
    } catch (error) {
      throw new ImportError("invalid-chunk", error instanceof DumpParseError ? error.message : "invalid staged link");
    }
    if (statement?.kind !== "link") {
      throw new ImportError("invalid-chunk", "a staged link is not a link statement");
    }
    const { deferred } = statement.table;
    const bound = bind(statement.literals);
    const table = quoteIdentifier(statement.table.name);
    const set = deferred.map((c, i) => `${quoteIdentifier(c)} = ${bound.exprs[i]!}`).join(", ");
    const match = keyMatch(statement.table, bound.exprs.slice(deferred.length));
    let rows;
    try {
      const update = `UPDATE ${table} SET ${set} WHERE ${match} RETURNING ${rowBytes(statement.table)} AS size`;
      rows = sql.exec<{ size: number }>(update, ...bound.params).toArray();
    } catch (error) {
      // A constraint the value breaks (a dangling reference, a CHECK): the import cannot complete.
      throw new ImportError("link-failed", `a ${statement.table.name} link failed: ${errorMessage(error)}`);
    }
    if (rows.length === 0) {
      throw new ImportError("link-target-missing", `link to a missing ${statement.table.name} row`);
    }
    rewritten += rows[0]?.size ?? 0;
    last = name;
  }
  if (last !== null) {
    sql.exec(`DELETE FROM kopje_state WHERE ${LINK_RANGE} AND name <= ?`, last);
  }
  return hasStagedLinks(sql);
}

// The trigger quotes_count_inserted adds 1 to the quoted status's quotes_count for each accepted quote a chunk inserts,
// over a statuses row that already holds its dumped count (statuses precede quotes in the catalog, and an import begins
// only in a Store without quotes). correctQuoteCounts takes it off again before the checksums start, bounded by maxRows
// and maxBytes as applyStagedLinks is. The walk is pinned to the primary key's index, so it seeks to its cursor under
// any statistics (a rowid range scans from the start under singleton statistics). The cursor is the key's canonical
// literal, bound back exactly, and no stored id is decoded (DATA-6). Returns QUOTE_COUNTS_DONE once every quote is
// read.
export function correctQuoteCounts(
  sql: SqlStorage,
  tables: readonly TableSpec[],
  after: string | null,
  maxBytes: number,
  maxRows: number,
): string {
  const statuses = tables.find((t) => t.name === "statuses");
  if (statuses === undefined || !tables.some((t) => t.name === "quotes")) {
    return QUOTE_COUNTS_DONE;
  }
  const cursor = after === null ? null : bind([after]);
  const quotes = [
    ...sql
      .exec(
        `SELECT ${readColumn("status_id").join(", ")}, CAST(rowid AS TEXT),` +
          ` (state = 'accepted' AND quoted_status_id IS NOT NULL)` +
          " FROM quotes INDEXED BY sqlite_autoindex_quotes_1" +
          (cursor === null ? "" : ` WHERE status_id > ${cursor.exprs[0]!}`) +
          " ORDER BY status_id LIMIT ?",
        ...(cursor?.params ?? []),
        maxRows,
      )
      .raw(),
  ].map(([type, value, at, counted]) => ({ key: valueLiteral(type ?? null, value ?? null), at, counted }));
  const update =
    "UPDATE statuses SET quotes_count = quotes_count - 1" +
    " WHERE id = (SELECT quoted_status_id FROM quotes WHERE rowid = CAST(? AS INTEGER))" +
    ` RETURNING ${rowBytes(statuses)} AS size`;
  let rewritten = 0;
  for (const [index, quote] of quotes.entries()) {
    if (quote.counted === 1) {
      rewritten += sql.exec<{ size: number }>(update, quote.at ?? null).toArray()[0]?.size ?? 0;
    }
    if (rewritten >= maxBytes && index < quotes.length - 1) {
      return quote.key;
    }
  }
  return quotes.length < maxRows ? QUOTE_COUNTS_DONE : (quotes.at(-1)?.key ?? QUOTE_COUNTS_DONE);
}

// Where correctQuoteCounts stands once every quote is read (a literal is never empty).
export const QUOTE_COUNTS_DONE = "";

function nextStagedLink(sql: SqlStorage, after: string | null): { name: string; value: string } | null {
  const query = `SELECT name, value FROM kopje_state WHERE ${LINK_RANGE} AND name > ? ORDER BY name LIMIT 1`;
  return sql.exec<{ name: string; value: string }>(query, after ?? "").toArray()[0] ?? null;
}

// Removes up to `limit` staged links (a reset). Returns how many were removed.
export function dropStagedLinks(sql: SqlStorage, limit: number): number {
  return sql.exec(
    `DELETE FROM kopje_state WHERE name IN (SELECT name FROM kopje_state WHERE ${LINK_RANGE} ORDER BY name LIMIT ?)`,
    limit,
  ).rowsWritten;
}

function bind(literals: readonly string[]): { exprs: string[]; params: SqlStorageValue[] } {
  try {
    return bindAll(literals);
  } catch (error) {
    throw new ImportError("invalid-chunk", error instanceof LiteralError ? error.message : "invalid literal");
  }
}

// The stored bytes of a row, as an SQL expression: what rewriting it costs.
export function rowBytes(spec: TableSpec): string {
  return spec.columns.map((c) => `coalesce(octet_length(${quoteIdentifier(c)}), 0)`).join(" + ");
}

function keyMatch(spec: TableSpec, exprs: readonly string[]): string {
  return spec.key.map((c, i) => `${quoteIdentifier(c)} = ${exprs[i]!}`).join(" AND ");
}

export type VerifyReport = {
  ok: boolean;
  tables: {
    name: string;
    rows: number;
    expectedRows: number;
    checksum: string;
    expectedChecksum: string;
    ok: boolean;
  }[];
  foreignKeyViolations: number;
  problems: string[];
};

export function compareResults(
  computed: readonly TableResult[],
  trailer: DumpTrailer,
  foreignKeyViolations: number,
): VerifyReport {
  const problems: string[] = [];
  const expected = new Map(trailer.tables.map((t) => [t.name, t]));
  const tables = computed.map((c) => {
    const want = expected.get(c.name);
    const ok = want !== undefined && want.rows === c.rows && want.checksum === c.checksum;
    if (want === undefined) {
      problems.push(`${c.name} is missing from the trailer`);
    } else if (!ok) {
      const checksum = want.checksum === c.checksum ? "matches" : "differs";
      problems.push(`${c.name}: ${c.rows} rows (expected ${want.rows}), checksum ${checksum}`);
    }
    return {
      name: c.name,
      rows: c.rows,
      expectedRows: want?.rows ?? -1,
      checksum: c.checksum,
      expectedChecksum: want?.checksum ?? "",
      ok,
    };
  });
  for (const name of expected.keys()) {
    if (!computed.some((c) => c.name === name)) {
      problems.push(`${name} is in the trailer but not in this Store`);
    }
  }
  if (foreignKeyViolations > 0) {
    problems.push(`foreign_key_check reported ${foreignKeyViolations} violation(s)`);
  }
  return { ok: problems.length === 0, tables, foreignKeyViolations, problems };
}

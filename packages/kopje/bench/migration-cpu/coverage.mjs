// Which tables a range of migrations names directly (#1761, D6): the identifiers of its files outside comments and
// string literals, through the admin's SQL tokenizer (src/platform/readonly-sql.ts), bare words as written and quoted
// identifiers ("…", `…`, […]) decoded from the file at the token's offset (a doubled quote is one), compared without
// case. A table that exists and is empty on the kept Store at the range's start, and is so named, fails the measure
// unless the releaser accepts it by name: its rows would not be measured. A column named like a table over-reports
// (the accept flag is the remedy); a table reached only through a cascade, trigger or foreign-key check is not seen.

import { tokenizeSql } from "../../src/platform/readonly-sql.ts";

/**
 * The quoted identifier starting at `at` in `sql`, decoded.
 * @param {string} sql
 * @param {number} at
 */
export function decodeQuoted(sql, at) {
  const open = sql[at];
  const close = open === "[" ? "]" : open;
  let out = "";
  for (let i = at + 1; i < sql.length; i += 1) {
    const c = sql[i];
    if (c === close) {
      if (close !== "]" && sql[i + 1] === close) {
        out += c;
        i += 1;
        continue;
      }
      return out;
    }
    out += c;
  }
  throw new Error(`an unterminated quoted identifier at ${at}`);
}

/**
 * Every identifier the files name, lower-cased.
 * @param {string[]} files the SQL of each file
 * @returns {Set<string>}
 */
export function namedIdentifiers(files) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const sql of files) {
    const tokens = tokenizeSql(sql);
    if (typeof tokens === "string") {
      throw new Error(`a range file cannot be tokenized: ${tokens}`);
    }
    for (const token of tokens) {
      if (token.kind === "word") {
        names.add(token.text.toLowerCase());
      } else if (token.kind === "other" && (token.text === '"' || token.text === "`" || token.text === "[")) {
        names.add(decodeQuoted(sql, token.at).toLowerCase());
      }
    }
  }
  return names;
}

/**
 * The named tables that are empty at the range's start: those not accepted, and those accepted.
 * @param {Set<string>} names
 * @param {Record<string, { rows: number }>} tables the probe's rows of the named tables that exist
 * @param {string[]} accepted
 */
export function emptyNamedTables(names, tables, accepted) {
  const acceptedSet = new Set(accepted.map((t) => t.toLowerCase()));
  /** @type {string[]} */
  const refused = [];
  /** @type {string[]} */
  const allowed = [];
  for (const [table, { rows }] of Object.entries(tables).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!names.has(table.toLowerCase()) || rows > 0) {
      continue;
    }
    (acceptedSet.has(table.toLowerCase()) ? allowed : refused).push(table);
  }
  return { refused, accepted: allowed };
}

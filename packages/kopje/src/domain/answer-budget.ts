import type { Page } from "./accounts";
import { ANSWER_BYTES, STATUS_ANSWER_BYTES } from "./answer-bytes";

// RES-3's budgets.
export { ANSWER_BYTES, STATUS_ANSWER_BYTES };

export const STATUS_ARRAY_ANSWER_BYTES = STATUS_ANSWER_BYTES - 1;

export const ARRAY_ANSWER_BYTES = ANSWER_BYTES - 1;

// JSON.stringify's UTF-8 size without building its string ("Heap at 8 MiB per answer", docs/threat-model.md). No
// BigInt or boxed primitives.
export function jsonBytes(value: unknown): number {
  return valueBytes(value, { marks: 0 }) ?? 0;
}

// RES-6: encoding JSON text again escapes only its `"` and `\` (control characters and lone surrogates are already
// ASCII escapes) and adds two quotes.
export function encodedTwiceBytes(value: unknown): number {
  const marks = { marks: 0 };
  const bytes = valueBytes(value, marks);
  return bytes === undefined ? 0 : bytes + marks.marks + 2;
}

type Marks = { marks: number };

function valueBytes(value: unknown, marks: Marks): number | undefined {
  switch (typeof value) {
    case "string":
      return stringBytes(value, marks);
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "bigint":
      throw new TypeError("a BigInt has no JSON");
  }
  if (value === null) {
    return 4;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === "function") {
    return valueBytes((json as () => unknown).call(value), marks);
  }
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(value.length - 1, 0);
    for (const item of value as unknown[]) {
      bytes += valueBytes(item, marks) ?? 4;
    }
    return bytes;
  }
  let bytes = 2;
  let members = 0;
  for (const [key, item] of Object.entries(value as object)) {
    const size = valueBytes(item, marks);
    if (size !== undefined) {
      bytes += (members++ > 0 ? 1 : 0) + stringBytes(key, marks) + 1 + size;
    }
  }
  return bytes;
}

function stringBytes(text: string, marks: Marks): number {
  let bytes = 2;
  let marked = 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else {
      const unit = unitJsonBytes(c);
      bytes += unit;
      marked += c === 0x22 || c === 0x5c ? 2 : unit === 6 || (unit === 2 && c < 0x80) ? 1 : 0;
    }
  }
  marks.marks += marked;
  return bytes;
}

export function unitJsonBytes(c: number): number {
  if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) {
    return 2;
  }
  if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff)) {
    return 6;
  }
  return c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
}

export type Admitted<T> = { items: T[]; bytes: number; consumed: number; cut: boolean };

// Admission (RES-3): stops at the first item that does not fit; an entry presented as undefined is consumed.
// `leading`: the first item is admitted whatever its size, so a continued answer moves on.
export function admit<T>(
  entries: Iterable<T | undefined>,
  budget: number,
  leading: boolean,
  size: (item: T) => number = itemBytes,
): Admitted<T> {
  const items: T[] = [];
  let bytes = 0;
  let consumed = 0;
  for (const item of entries) {
    if (item !== undefined) {
      const taken = size(item);
      if (bytes + taken > budget && !(leading && items.length === 0)) {
        return { items, bytes, consumed, cut: true };
      }
      bytes += taken;
      items.push(item);
    }
    consumed++;
  }
  return { items, bytes, consumed, cut: false };
}

export function itemBytes(item: unknown): number {
  return jsonBytes(item) + 1;
}

export function firstUses<T>(keys: readonly string[], stream: Iterator<T | undefined>): (key: string) => T | undefined {
  const seen = new Map<string, T | undefined>();
  let next = 0;
  return (key) => {
    while (!seen.has(key) && next < keys.length) {
      const result = stream.next();
      seen.set(keys[next++] ?? "", result.done === true ? undefined : result.value);
    }
    return seen.get(key);
  };
}

// A byte-omitted row lies before any candidate-window continuation, which is dropped (docs/visibility.md, "Read
// bounds").
export function admittedPage<R, T>(
  page: { rows: readonly R[]; newest: string | null; oldest: string | null; cut?: boolean },
  ascending: boolean,
  key: (row: R) => string,
  admitRows: (traversal: readonly R[]) => Admitted<T>,
): Page<T> {
  const traversal = ascending ? page.rows.toReversed() : page.rows;
  const admitted = admitRows(traversal);
  const items = ascending ? admitted.items.toReversed() : admitted.items;
  if (!admitted.cut) {
    return { items, newest: page.newest, oldest: page.oldest, cut: page.cut };
  }
  const last = traversal[admitted.consumed - 1];
  if (last === undefined) {
    throw new Error("a page admits its first row (admit with leading)");
  }
  return ascending
    ? { items, newest: key(last), oldest: page.oldest, cut: true }
    : { items, newest: page.newest, oldest: key(last), cut: true };
}

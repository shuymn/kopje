import { ROW_OBJECT_BYTES, VALUE_BYTES } from "./sql";

// A query's result columns as one map generate both its select list and its row heap bound, so the bound cannot drift
// from what it reads (RES-3). Imports only src/db/sql.ts, a leaf, so modules that build SQL at load can use it.

export type ColumnMap = Readonly<Record<string, string>>;

export function selectSql(columns: ColumnMap): string {
  return Object.entries(columns)
    .map(([name, expression]) => `${expression} AS ${name}`)
    .join(", ");
}

const FIXED_NUMERIC = new Set<string>();

// rowHeapSql counts it as VALUE_BYTES + 2 and never evaluates it, so an expression that costs a read adds nothing.
export function fixedNumeric(expression: string): string {
  FIXED_NUMERIC.add(expression);
  return expression;
}

const SAME_BYTES = new Map<string, string>();

// rowHeapSql measures the column from its record header and never evaluates the expression, which would load the whole
// stored value (RES-3).
export function sameBytesAs(expression: string, column: string): string {
  SAME_BYTES.set(expression, column);
  return expression;
}

// Bounds rowHeapBytes (src/db/sql.ts). octet_length of a column loads no value; UTF-8 bytes bound UTF-16 code units.
// balancedSum keeps the expression depth logarithmic: SQLite refuses deeper than 100 (test-node/sql-depth.ts).
export function rowHeapSql(columns: ColumnMap): string {
  return balancedSum([
    String(ROW_OBJECT_BYTES),
    ...Object.values(columns).map((expression) =>
      FIXED_NUMERIC.has(expression)
        ? String(VALUE_BYTES + 2)
        : `(${VALUE_BYTES} + coalesce(2 * octet_length(${SAME_BYTES.get(expression) ?? expression}), 0))`,
    ),
  ]);
}

export function balancedSum(terms: readonly string[]): string {
  if (terms.length === 0) {
    return "0";
  }
  if (terms.length === 1) {
    return terms[0]!;
  }
  const half = Math.ceil(terms.length / 2);
  return `(${balancedSum(terms.slice(0, half))} + ${balancedSum(terms.slice(half))})`;
}

export type FixedColumns = { readonly columns: ColumnMap; readonly rowHeap: number };

export function fixedColumns<C extends ColumnMap>(
  columns: C,
  bytes: { readonly [K in keyof C]: number },
): FixedColumns {
  return {
    columns,
    rowHeap: Object.keys(columns).reduce((sum, name) => sum + VALUE_BYTES + 2 * bytes[name]!, ROW_OBJECT_BYTES),
  };
}

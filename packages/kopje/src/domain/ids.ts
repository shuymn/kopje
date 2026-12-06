import type { Db } from "../db/sql";

export const NEW_GENERATION = "(abs(random()) % 9007199254740991)";

// API IDs: 18-digit snowflakes, (ms << 16) | 16 random bits, kept as TEXT and never read as JS numbers.

export type RandomInt = (maxExclusive: number) => number;

// Rejection sampling keeps the result uniform; maxExclusive is in [1, 2^31].
export const cryptoRandomInt: RandomInt = (maxExclusive) => {
  const mask = 2 ** Math.ceil(Math.log2(maxExclusive)) - 1;
  const buffer = new Uint32Array(1);
  for (;;) {
    const value = (crypto.getRandomValues(buffer)[0] ?? 0) & mask;
    if (value < maxExclusive) {
      return value;
    }
  }
};

export const EARLIEST_MS = Date.UTC(2018, 4, 10);

function snowflakeValue(ms: number, random: RandomInt): bigint {
  return (BigInt(ms) << 16n) | BigInt(random(0x10000));
}

function format(id: bigint): string {
  const text = id.toString();
  if (text.length !== 18) {
    throw new RangeError(`snowflake out of range: ${text}`);
  }
  return text;
}

const LAST_LOCAL_ID = "last_local_id";

// Run inside the write operation that uses the ID, so both commit together. The clock comes from the caller: in a DO,
// Date.now() does not advance during a request.
export function allocateLocalId(db: Db, nowMs: number, random: RandomInt = cryptoRandomInt): string {
  const last = db.first<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", LAST_LOCAL_ID)?.value;
  const candidate = snowflakeValue(Math.max(nowMs, EARLIEST_MS), random);
  const id = format(last !== undefined && candidate <= BigInt(last) ? BigInt(last) + 1n : candidate);
  db.run("INSERT OR REPLACE INTO kopje_state (name, value) VALUES (?, ?)", LAST_LOCAL_ID, id);
  return id;
}

export function remoteId(published: string, nowMs: number, random: RandomInt = cryptoRandomInt): string {
  const parsed = Date.parse(published);
  const ms = Math.max(Number.isNaN(parsed) || parsed > nowMs ? nowMs : parsed, EARLIEST_MS);
  return format(snowflakeValue(Math.floor(ms / 1000) * 1000 + random(1000), random));
}

const MAX_ID_ATTEMPTS = 5;

export function insertWithFreshId<T>(table: string, generate: () => string, insert: (id: string) => T): T {
  for (let attempt = 1; ; attempt++) {
    const id = generate();
    try {
      return insert(id);
    } catch (error) {
      const collided = error instanceof Error && error.message.includes(`UNIQUE constraint failed: ${table}.id`);
      if (!collided || attempt >= MAX_ID_ATTEMPTS) {
        throw error;
      }
    }
  }
}

// Ruby's whitespace (ISSPACE): space, \t, \n, \v, \f and \r. No other character is skipped.
const RUBY_SPACE = new Set([" ", "\t", "\n", "\v", "\f", "\r"]);
const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";

// Ruby's String#to_i, as Mastodon maps media_ids and allowed_mentions (`.map(&:to_i)`); text, so ids above 2^53 stay
// exact.
export function requestedId(value: string): string {
  let i = 0;
  while (RUBY_SPACE.has(value[i] ?? "")) {
    i++;
  }
  const negative = value[i] === "-";
  if (value[i] === "-" || value[i] === "+") {
    i++;
  }
  if (value[i] === "0" && (value[i + 1] === "d" || value[i + 1] === "D")) {
    i += 2;
  }
  let digits = "";
  while (isDigit(value[i])) {
    digits += value[i];
    i++;
    if (value[i] === "_" && isDigit(value[i + 1])) {
      i++;
    }
  }
  const number = digits.replace(/^0+/, "");
  return number === "" ? "0" : negative ? `-${number}` : number;
}

// Imported ids are 18-character TEXT padded with leading zeros (000000000000000123).
export function storedIdOf(requested: string): string {
  return /^\d{1,18}$/.test(requested) ? requested.padStart(18, "0") : requested;
}

// SQLite makes a counter past 2^63 - 1 a REAL, whose TEXT is not its number; the statement's `exact` catches it
// (DATA-6).
export function requireExactIncrement(exact: number, counter: string): void {
  if (exact !== 1) {
    throw new Error(`${counter} is exhausted`);
  }
}

// A larger id would saturate CAST to 2^63 - 1 and name the row stored there (DATA-6).
export function isIntegerKey(id: string): boolean {
  return /^\d{1,19}$/.test(id) && (id.length < 19 || id <= "9223372036854775807");
}

const INTEGER_MIN = -(2n ** 63n);
const INTEGER_MAX = 2n ** 63n - 1n;

// DATA-6.
export function isIntegerText(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?:0|-?[1-9]\d{0,18})$/.test(value)) {
    return false;
  }
  const n = BigInt(value);
  return n >= INTEGER_MIN && n <= INTEGER_MAX;
}

// DATA-6.
export function compareIntegers(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

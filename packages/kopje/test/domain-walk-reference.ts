import fc from "fast-check";

// The domain-block rule over a key's bytes (R-exact, docs/visibility.md "The label bound"), for the properties that
// hold audience.ts ruledSql to it on Node's SQLite and on both workerd runtimes. Let K be the key's bytes, P its bytes
// before the first NUL, D the dot bytes of P and t_j the bytes of P after its (D - j)-th dot. The walk's rows are K
// with dots D when D < MAX_BLOCK_LABELS, else t_(MAX_BLOCK_LABELS - 1) with that many dots, then one label fewer a row
// down to one dot; a key past DNS_NAME_UTF8_BYTES is the one row (NULL, -1). Rows of 1 to MAX_BLOCK_LABELS - 1 dots
// are sought, and the walk stops at the first one a block equals byte for byte, whose rule is the key's.

export type Bound = { labels: number; bytes: number };
export type WalkRow = { hex: string | null; dots: number };
export type Block = { hex: string; suspend: boolean; rejectMedia: boolean };

const DOT = 0x2e;

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join("");

export const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

// The bytes of `key` before its first NUL.
export function prefixOf(key: Uint8Array): Uint8Array {
  const nul = key.indexOf(0);
  return nul < 0 ? key : key.subarray(0, nul);
}

// The walk's rows of `key` with no block, nearest first.
export function literalRows(key: Uint8Array, bound: Bound): WalkRow[] {
  if (key.length > bound.bytes) {
    return [{ hex: null, dots: -1 }];
  }
  const prefix = prefixOf(key);
  const dots = Array.from(prefix).flatMap((byte, at) => (byte === DOT ? [at] : []));
  const most = bound.labels - 1;
  const tail = (j: number): WalkRow => ({ hex: toHex(prefix.subarray(dots[dots.length - j - 1]! + 1)), dots: j });
  const first = dots.length <= most ? { hex: toHex(key), dots: dots.length } : tail(most);
  const rows = [first];
  for (let j = first.dots - 1; j >= 1; j--) {
    rows.push(tail(j));
  }
  return rows;
}

// The rule of `key` under `blocks`: the block its walk stops at, if any, and whether the key is past the bound.
export function ruleOf(
  key: Uint8Array,
  blocks: readonly Block[],
  bound: Bound,
): { past: boolean; block?: Block | undefined } {
  const rows = literalRows(key, bound);
  if (rows[0]!.dots < 0) {
    return { past: true };
  }
  const byHex = new Map(blocks.map((block) => [block.hex, block]));
  const sought = rows.find((row) => row.dots >= 1 && row.dots < bound.labels && byHex.has(row.hex!));
  return { past: false, block: sought === undefined ? undefined : byHex.get(sought.hex!) };
}

// The three answers of the rule for `key`: coverage (hostCoveredSql), cached media (hostMediaRejectedSql), and the
// presenters' verdict on an account whose stored domain is `key` (presentedMediaRejectedSql, keyed by rtrim(domain,
// '.')).
export function answersOf(key: Uint8Array, blocks: readonly Block[], bound: Bound): [number, number, number] {
  const rule = ruleOf(key, blocks, bound);
  let end = key.length;
  while (end > 0 && key[end - 1] === DOT) {
    end--;
  }
  const presented = ruleOf(key.subarray(0, end), blocks, bound);
  return [
    Number(rule.past || rule.block?.suspend === true),
    Number(rule.past || rule.block?.rejectMedia === true),
    Number(!presented.past && presented.block?.rejectMedia === true),
  ];
}

// Whether some maximal run of continuation bytes (0x80-0xBF) of `bytes` follows no lead byte (0xC0-0xFF), a stray run:
// without one, SQLite's character functions count the same characters on both runtimes and no dot is inside a
// character (which holds for valid UTF-8 and for some malformed bytes too).
export function hasStrayRun(bytes: Uint8Array): boolean {
  return !bytes.every((byte, at) => {
    if ((byte & 0xc0) !== 0x80) {
      return true;
    }
    let lead = at - 1;
    while (lead >= 0 && (bytes[lead]! & 0xc0) === 0x80) {
      lead--;
    }
    return lead >= 0 && bytes[lead]! >= 0xc0;
  });
}

// The walk of the production statement `walk` (a ruledSql EXISTS over one key) as its rows, its final SELECT replaced:
// hex(d) cannot tell NULL from '', so `n` says which.
export function walkRowsSql(walk: string): string {
  const start = "EXISTS (WITH RECURSIVE ";
  const final = "SELECT 1 FROM ps ";
  if (!walk.startsWith(start) || walk.indexOf(final) !== walk.lastIndexOf(final) || !walk.includes(final)) {
    throw new Error("not one walk");
  }
  return `${walk.slice("EXISTS (".length, walk.indexOf(final))}SELECT hex(d) AS h, d IS NULL AS n, dots FROM ps`;
}

// The walk as main had it, before it was anchored (one row a dot), as rows of the key `key`.
export function mainWalkRowsSql(key: string, bound: Bound): string {
  const named = `length(CAST(d AS BLOB)) <= ${bound.bytes}`;
  return `WITH RECURSIVE pk(d) AS (SELECT ${key}),
		ps(d, dots) AS (SELECT CASE WHEN ${named} THEN d END,
				CASE WHEN ${named} THEN length(d) - length(replace(d, '.', '')) ELSE -1 END FROM pk
			UNION ALL SELECT substr(d, instr(d, '.') + 1), dots - 1 FROM ps WHERE dots > 1)
		SELECT hex(d) AS h, d IS NULL AS n, dots FROM ps`;
}

// Rows as SQLite returns them from walkRowsSql or mainWalkRowsSql.
export function rowsOf(rows: readonly { h: string; n: number; dots: number }[]): WalkRow[] {
  return rows.map((row) => ({ hex: row.n === 1 ? null : row.h, dots: row.dots }));
}

const bytesOf = (text: string) => [...new TextEncoder().encode(text)];

// Valid UTF-8 tokens, and a lone surrogate as workerd binds one (ED A0 80).
const TEXT_TOKENS: number[][] = [
  ..."az-09~A\"\\'".split("").map(bytesOf),
  bytesOf("é"),
  bytesOf("日本"),
  bytesOf("😀"),
  [0x00],
  [0x1f],
  [0x7f],
  [0xed, 0xa0, 0x80],
];

const byte = (min: number, max: number) => fc.integer({ min, max });
const labelsKey = (label: fc.Arbitrary<number[]>, most: number) =>
  fc
    .oneof(
      fc.array(label, { minLength: 1, maxLength: 8 }),
      fc.array(label, { minLength: 9, maxLength: most }),
      fc.array(label, { minLength: 9, maxLength: most }),
    )
    .map((labels) => labels.flatMap((bytes, at) => (at === 0 ? bytes : [DOT, ...bytes])));

// A label of valid UTF-8: up to four tokens.
const textLabel = fc.array(fc.constantFrom(...TEXT_TOKENS), { maxLength: 4 }).map((tokens) => tokens.flat());

// A label of any bytes: lead bytes with 0 to 4 continuation bytes, stray continuation runs, NUL, controls, ASCII and
// random bytes.
const byteLabel = fc
  .array(
    fc.oneof(
      fc.tuple(byte(0xc0, 0xff), fc.array(byte(0x80, 0xbf), { maxLength: 4 })).map(([lead, rest]) => [lead, ...rest]),
      fc.array(byte(0x80, 0xbf), { minLength: 1, maxLength: 3 }),
      fc.constantFrom([0x00], [0x01], [0x1f], [0x22], [0x5c], [0x61], [0x62]),
      byte(0, 0xff).map((b) => [b]),
    ),
    { maxLength: 4 },
  )
  .map((parts) => parts.flat());

// Random bytes, most of them dots.
const dotHeavy = fc
  .array(fc.oneof({ weight: 3, arbitrary: fc.constant(DOT) }, { weight: 2, arbitrary: byte(0, 0xff) }), {
    minLength: 1,
    maxLength: 60,
  })
  .map((bytes) => bytes);

// The generator of keys, as bytes: valid UTF-8 keys of 1 to 40 labels, byte keys of 1 to 45 labels, dot-heavy bytes,
// and keys near `bound.bytes`: about a thousand dots with stray bytes, and short keys padded with dots to one byte
// below, at and past the bound.
export function keyArbitrary(bound: Bound): fc.Arbitrary<Uint8Array> {
  const short = fc.oneof(labelsKey(textLabel, 40), labelsKey(byteLabel, 45), dotHeavy);
  const dotted = fc
    .tuple(
      fc.integer({ min: bound.bytes - 12, max: bound.bytes + 1 }),
      fc.array(fc.tuple(fc.nat(), fc.oneof(byte(0x80, 0xbf), byte(0xc0, 0xff), byte(0x61, 0x7a))), { maxLength: 6 }),
    )
    .map(([length, strays]) => {
      const bytes = Array.from({ length }, () => DOT);
      for (const [at, stray] of strays) {
        bytes[at % length] = stray;
      }
      return [...bytes, 0x61];
    });
  const padded = fc
    .tuple(short, fc.integer({ min: bound.bytes - 1, max: bound.bytes + 1 }), fc.boolean())
    .map(([key, length, front]) => {
      const dots = Array.from({ length: Math.max(0, length - key.length) }, () => DOT);
      return front ? [...dots, ...key] : [...key, ...dots];
    });
  return fc
    .oneof({ weight: 6, arbitrary: short }, { weight: 1, arbitrary: dotted }, { weight: 1, arbitrary: padded })
    .map((bytes) => Uint8Array.from(bytes));
}

// Candidate block domains for `key`: its reference rows, the rows of main's walk, P, the key, and tails of those.
export function blockSetsArbitrary(
  key: Uint8Array,
  mainRows: readonly WalkRow[],
  bound: Bound,
): fc.Arbitrary<Block[][]> {
  const sources = [
    ...literalRows(key, bound).flatMap((row) => (row.hex === null ? [] : [fromHex(row.hex)])),
    ...mainRows.flatMap((row) => (row.hex === null ? [] : [fromHex(row.hex)])),
    prefixOf(key),
    key,
  ].filter((source) => source.length > 0);
  if (sources.length === 0) {
    return fc.constant([[], [], [], []]);
  }
  const domain = fc
    .tuple(fc.constantFrom(...sources), fc.nat(), fc.boolean())
    .map(([source, cut, whole]) => toHex(whole ? source : source.subarray(cut % source.length)));
  const block = fc
    .tuple(domain, fc.boolean(), fc.boolean())
    .map(([hex, suspend, rejectMedia]) => ({ hex, suspend, rejectMedia }));
  return fc.array(fc.array(block, { minLength: 1, maxLength: 3 }), { minLength: 4, maxLength: 4 });
}

// A database the property runs its statements on: Node's SQLite or a Durable Object's.
export type WalkDb = { all: (sql: string, ...params: (string | number)[]) => Record<string, unknown>[] };

// What one key's check saw, for the property's counts.
export type KeySeen = { strayRun: boolean; past: boolean; nul: boolean; dots: number; matched: number };

// The production statements a property compares with the reference, over the key bound as hex (?1).
export type WalkStatements = { rows: string; covered: string; cached: string; presented: string };

const KEY = "CAST(unhex(?1) AS TEXT)";

// The statements from the production builders, each over the key KEY.
export function walkStatements(builders: {
  hostCoveredSql: (host: string) => string;
  hostMediaRejectedSql: (host: string) => string;
  presentedMediaRejectedSql: (x: string) => string;
}): WalkStatements {
  const covered = builders.hostCoveredSql(KEY);
  return {
    rows: walkRowsSql(covered),
    covered: `SELECT ${covered} AS c`,
    cached: `SELECT ${builders.hostMediaRejectedSql(KEY)} AS c`,
    presented: `SELECT (SELECT ${builders.presentedMediaRejectedSql("pa")} FROM (SELECT ${KEY} AS domain) pa) AS c`,
  };
}

// Checks `key`'s walk rows with no block, then each of its block sets' answers, against the reference: the first
// difference, or the key's counts.
export function checkKey(
  db: WalkDb,
  statements: WalkStatements,
  key: Uint8Array,
  blockSets: (mainRows: WalkRow[]) => Block[][],
  bound: Bound,
): { mismatch: string } | KeySeen {
  const hex = toHex(key);
  db.all("DELETE FROM instance_domain_blocks");
  const rows = rowsOf(db.all(statements.rows, hex) as { h: string; n: number; dots: number }[]);
  const expected = literalRows(key, bound);
  if (JSON.stringify(rows) !== JSON.stringify(expected) || rows.length > bound.labels - 1) {
    return { mismatch: `rows of ${hex}: ${JSON.stringify(rows)} against ${JSON.stringify(expected)}` };
  }
  const mainRows = rowsOf(db.all(mainWalkRowsSql(KEY, bound), hex) as { h: string; n: number; dots: number }[]);
  let matched = 0;
  for (const set of blockSets(mainRows)) {
    db.all("DELETE FROM instance_domain_blocks");
    for (const block of set) {
      try {
        db.all(
          `INSERT OR IGNORE INTO instance_domain_blocks (domain, severity, reject_media, created_at, updated_at)
						VALUES (CAST(unhex(?1) AS TEXT), ?2, ?3, '', '')`,
          block.hex,
          block.suspend ? "suspend" : "noop",
          block.rejectMedia ? 1 : 0,
        );
      } catch {
        // Refused by the table's CHECK: not a block any Store can hold.
      }
    }
    const stored = (
      db.all("SELECT hex(domain) AS h, severity, reject_media FROM instance_domain_blocks") as {
        h: string;
        severity: string;
        reject_media: number;
      }[]
    ).map((row) => ({ hex: row.h, suspend: row.severity === "suspend", rejectMedia: row.reject_media === 1 }));
    const answers = [statements.covered, statements.cached, statements.presented].map(
      (sql) => (db.all(sql, hex)[0] as { c: number }).c,
    );
    const reference = answersOf(key, stored, bound);
    if (JSON.stringify(answers) !== JSON.stringify(reference)) {
      return { mismatch: `${hex} under ${JSON.stringify(stored)}: ${answers.join()} against ${reference.join()}` };
    }
    matched += ruleOf(key, stored, bound).block === undefined ? 0 : 1;
  }
  const prefix = prefixOf(key);
  return {
    strayRun: hasStrayRun(prefix),
    past: expected[0]!.dots < 0,
    nul: prefix.length < key.length,
    dots: Array.from(prefix).filter((byte) => byte === DOT).length,
    matched,
  };
}

// The counts a property reports over its keys.
export function tally(seen: readonly KeySeen[], bound: Bound): Record<string, number> {
  return {
    keys: seen.length,
    noStrayRun: seen.filter((s) => !s.strayRun).length,
    strayRun: seen.filter((s) => s.strayRun).length,
    strayRunAnchored: seen.filter((s) => s.strayRun && !s.past && s.dots > bound.labels - 1).length,
    anchored: seen.filter((s) => !s.past && s.dots > bound.labels - 1).length,
    past: seen.filter((s) => s.past).length,
    nul: seen.filter((s) => s.nul).length,
    blockSets: seen.length * 4,
    matched: seen.reduce((sum, s) => sum + s.matched, 0),
  };
}

// The actor host as main cut it from an actor id, by character positions, kept here apart from production (audience.ts
// uriTextHostSql still cuts inDomainSql's host this way): the byte cut uriHostSql makes of the walk's key equals it when
// no stray continuation run is involved.
export const MAIN_URI_HOST = (uri: string) => {
  const rest = `substr(${uri}, instr(${uri}, '://') + 3)`;
  const hostPort = `substr(${rest}, 1, instr(${rest} || '/', '/') - 1)`;
  return `rtrim(lower(substr(${hostPort}, 1, instr(${hostPort} || ':', ':') - 1)), '.')`;
};

const indexOfBytes = (haystack: Uint8Array, needle: readonly number[]): number => {
  for (let at = 0; at + needle.length <= haystack.length; at++) {
    if (needle.every((byte, k) => haystack[at + k] === byte)) {
      return at;
    }
  }
  return -1;
};

// The actor host of the id `uri` over its bytes: the bytes after its first `://` up to the first NUL, `/` or `:`,
// ASCII lowercased (SQLite's lower), without trailing dots; none when a NUL comes before that `://`. An id without
// `://` starts at its third character, `thirdOn` (SQLite's substr(uri, 3), which counts characters by its runtime).
export function uriHostOf(uri: Uint8Array, thirdOn: Uint8Array): Uint8Array {
  const scheme = indexOfBytes(uri, [0x3a, 0x2f, 0x2f]);
  const nul = uri.indexOf(0);
  const rest =
    scheme < 0 ? prefixOf(thirdOn) : nul >= 0 && nul < scheme ? new Uint8Array() : prefixOf(uri.subarray(scheme + 3));
  let end = rest.findIndex((b) => b === 0x2f || b === 0x3a);
  end = end < 0 ? rest.length : end;
  const host = Uint8Array.from(rest.subarray(0, end), (b) => (b >= 0x41 && b <= 0x5a ? b + 0x20 : b));
  let trimmed = host.length;
  while (trimmed > 0 && host[trimmed - 1] === DOT) {
    trimmed--;
  }
  return host.subarray(0, trimmed);
}

// Actor ids whose host is empty: none at all, too short for a third character, `://` alone, a NUL right after it, and
// a NUL before it. The host is '' there, never NULL, as main's cut gives (SQLite's substr of an empty BLOB is NULL).
export const EMPTY_HOST_URIS: readonly Uint8Array[] = [
  [],
  bytesOf("ab"),
  bytesOf("https://"),
  [...bytesOf("https://"), 0x00, ...bytesOf("a.b/u")],
  [...bytesOf("ab.cd"), 0x00, ...bytesOf("://evil.example/u")],
].map((bytes) => Uint8Array.from(bytes));

// The statement checkUriHost reads an actor id `?1` (hex) with: the host and main's, each as hex and whether it is
// NULL (hex() reads NULL as ''), and the id's third character on (uriHostOf).
export const uriHostStatement = (uriHost: (uri: string) => string): string => {
  const uri = "CAST(unhex(?1) AS TEXT)";
  return `SELECT hex(${uriHost(uri)}) AS host, (${uriHost(uri)}) IS NULL AS hostNull, hex(${MAIN_URI_HOST(uri)}) AS main,
		(${MAIN_URI_HOST(uri)}) IS NULL AS mainNull, hex(substr(${uri}, 3)) AS third`;
};

export type UriHostRow = { host: string; hostNull: number; main: string; mainNull: number; third: string };

// A row of uriHostStatement against the reference: a host that is never NULL, uriHostOf's bytes, and main's character
// cut where the id has no stray run. Whether it was compared with main's cut.
export function checkUriHost(bytes: Uint8Array, row: UriHostRow): boolean {
  const at = toHex(bytes);
  if (row.hostNull !== 0 || row.mainNull !== 0) {
    throw new Error(`${at}: a NULL host (ours ${row.hostNull}, main's ${row.mainNull})`);
  }
  if (row.host !== toHex(uriHostOf(bytes, fromHex(row.third)))) {
    throw new Error(`${at}: host ${row.host}, the reference ${toHex(uriHostOf(bytes, fromHex(row.third)))}`);
  }
  if (hasStrayRun(bytes)) {
    return false;
  }
  if (row.host !== row.main) {
    throw new Error(`${at}: host ${row.host}, main's ${row.main}`);
  }
  return true;
}

// Actor ids of any bytes: a scheme (sometimes with NUL or stray bytes), mostly `://`, a host from keyArbitrary, an
// optional port and path; and random bytes.
export function uriArbitrary(bound: Bound): fc.Arbitrary<Uint8Array> {
  const scheme = fc.oneof(
    fc.constantFrom(bytesOf("https"), bytesOf("http"), bytesOf("HTTPS")),
    byteLabel,
    fc.constantFrom([0x68, 0x00, 0x73], [0xc2, 0x80], [0x80, 0x68], bytesOf("é")),
  );
  const separator = fc.oneof(
    { weight: 8, arbitrary: fc.constant(bytesOf("://")) },
    { weight: 1, arbitrary: fc.constantFrom(bytesOf(":/"), [], bytesOf("://://")) },
  );
  const tail = fc.oneof(
    fc.constant([]),
    fc.constantFrom(bytesOf("/users/u"), bytesOf(":443/u"), bytesOf(":8080"), bytesOf("/"), bytesOf("/a:b")),
    byteLabel.map((bytes) => [0x2f, ...bytes]),
  );
  const host = keyArbitrary(bound).map((key) => [...key]);
  return fc.oneof(
    { weight: 8, arbitrary: fc.tuple(scheme, separator, host, tail).map((parts) => Uint8Array.from(parts.flat())) },
    { weight: 1, arbitrary: fc.uint8Array({ maxLength: 40 }) },
  );
}

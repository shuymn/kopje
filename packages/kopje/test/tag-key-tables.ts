// The Unicode tables a hashtag key's fixed point rests on (src/domain/tag-name.ts normalizeTag), derived from the
// runtime's normalization; test-node/tag-key-fixed-points.test.ts proves the fixed point from them. It imports nothing,
// so scripts/tag-key-literals.mjs runs it on Node. JavaScript exposes no combining classes, so they are read from
// canonical reordering against U+0334 (class 1) and U+0345 (class 240).

const HANGUL_FIRST = 0xac00;
const HANGUL_LAST = 0xd7a3;

export type TagKeyTables = {
  eligible: Uint8Array;
  rank: Map<number, number>;
  pieces: Map<number, number[]>;
  pairs: Map<number, number>;
};

export function isHangulSyllable(cp: number): boolean {
  return cp >= HANGUL_FIRST && cp <= HANGUL_LAST;
}

function isSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

export function codePoints(text: string): number[] {
  return [...text].map((c) => c.codePointAt(0)!);
}

export function deriveTagKeyTables(normalizeOnce: (name: string) => string): TagKeyTables {
  const eligible = new Uint8Array(0x110000);
  const nonstarters: number[] = [];
  for (let cp = 0; cp < 0x110000; cp++) {
    if (isSurrogate(cp)) {
      continue;
    }
    const c = String.fromCodePoint(cp);
    if (c.normalize("NFKC") === c && c.toLowerCase() === c && normalizeOnce(c) === c) {
      eligible[cp] = 1;
    }
    if (c.normalize("NFD") === c && (reorders(c, "\u0334") || reorders("\u0345", c))) {
      nonstarters.push(cp);
    }
  }
  const above = (a: number, b: number) => reorders(String.fromCodePoint(a), String.fromCodePoint(b));
  nonstarters.sort((a, b) => (above(a, b) ? 1 : above(b, a) ? -1 : 0));
  const rank = new Map<number, number>();
  let r = 0;
  nonstarters.forEach((cp, i) => {
    if (i === 0 || above(cp, nonstarters[i - 1]!)) {
      r++;
    }
    rank.set(cp, r);
  });
  const rankOf = (cp: number) => rank.get(cp) ?? 0;
  const pieces = new Map<number, number[]>();
  const pairs = new Map<number, number>();
  for (let cp = 0; cp < 0x110000; cp++) {
    if (isSurrogate(cp) || isHangulSyllable(cp)) {
      continue;
    }
    const y = String.fromCodePoint(cp);
    const nfd = codePoints(y.normalize("NFD"));
    if (eligible[cp] === 1 && nfd.length > 1) {
      pieces.set(cp, nfd);
    }
    if (nfd.length < 2 || y.normalize("NFC") !== y) {
      continue;
    }
    const last = nfd.at(-1)!;
    const first = codePoints(String.fromCodePoint(...nfd.slice(0, -1)).normalize("NFC"));
    if (first.length !== 1) {
      throw new Error(`U+${hex(cp)}: the NFD before its last code point does not compose to one character`);
    }
    const before = codePoints(String.fromCodePoint(first[0]!).normalize("NFD")).at(-1)!;
    if (rankOf(last) !== 0 && rankOf(last) < rankOf(before)) {
      throw new Error(`U+${hex(cp)}: its last code point sorts before the piece it follows`);
    }
    if (String.fromCodePoint(first[0]!, last).normalize("NFC") !== y) {
      throw new Error(`U+${hex(cp)}: its pair does not compose to it`);
    }
    pairs.set(first[0]! * 0x110000 + last, cp);
  }
  return { eligible, rank, pieces, pairs };
}

function reorders(a: string, b: string): boolean {
  return (a + b).normalize("NFD") === b + a;
}

export function hex(cp: number): string {
  return cp.toString(16).toUpperCase().padStart(4, "0");
}

export function composite(tables: TagKeyTables, x: number, m: number): number | undefined {
  if (x >= 0x1100 && x <= 0x1112 && m >= 0x1161 && m <= 0x1175) {
    return HANGUL_FIRST + ((x - 0x1100) * 21 + (m - 0x1161)) * 28;
  }
  if (isHangulSyllable(x) && (x - HANGUL_FIRST) % 28 === 0 && m >= 0x11a8 && m <= 0x11c2) {
    return x + m - 0x11a7;
  }
  return tables.pairs.get(x * 0x110000 + m);
}

export function seconds(tables: TagKeyTables): Set<number> {
  const out = new Set<number>();
  for (const key of tables.pairs.keys()) {
    out.add(key % 0x110000);
  }
  for (let cp = 0x1161; cp <= 0x1175; cp++) {
    out.add(cp);
  }
  for (let cp = 0x11a8; cp <= 0x11c2; cp++) {
    out.add(cp);
  }
  return out;
}

export function tableNfc(tables: TagKeyTables, text: string): string {
  const rankOf = (cp: number) => tables.rank.get(cp) ?? 0;
  const expanded = codePoints(text).flatMap((cp) => tables.pieces.get(cp) ?? [cp]);
  const sorted: number[] = [];
  for (let i = 0; i < expanded.length;) {
    let j = i;
    while (j < expanded.length && rankOf(expanded[j]!) > 0) {
      j++;
    }
    if (j === i) {
      sorted.push(expanded[i]!);
      i++;
      continue;
    }
    sorted.push(...expanded.slice(i, j).toSorted((a, b) => rankOf(a) - rankOf(b)));
    i = j;
  }
  const out: number[] = [];
  let x: number | null = null;
  let left: number[] = [];
  for (const m of sorted) {
    const r = rankOf(m);
    if (x === null) {
      if (r === 0) {
        x = m;
      } else {
        out.push(m);
      }
      continue;
    }
    const y = composite(tables, x, m);
    if (y !== undefined && (left.length === 0 || (r > 0 && rankOf(left.at(-1)!) < r))) {
      x = y;
    } else if (r === 0) {
      out.push(x, ...left);
      x = m;
      left = [];
    } else {
      left.push(m);
    }
  }
  if (x !== null) {
    out.push(x, ...left);
  }
  return String.fromCodePoint(...out);
}

export type TagKeyRows = {
  chars: [number, number][];
  triggers: [number, number][];
  pieces: [number, number, number][];
  ccc: [number, number][];
  pairs: [number, number, number][];
};

function ranges(flags: (cp: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  for (let cp = 0; cp < 0x110000; cp++) {
    if (!flags(cp)) {
      continue;
    }
    const last = out.at(-1);
    if (last !== undefined && last[1] === cp - 1) {
      last[1] = cp;
    } else {
      out.push([cp, cp]);
    }
  }
  return out;
}

export function tagKeyRows(tables: TagKeyTables): TagKeyRows {
  const second = seconds(tables);
  const first = (cp: number) => tables.pieces.get(cp)?.[0] ?? cp;
  return {
    chars: ranges((cp) => tables.eligible[cp] === 1),
    triggers: ranges(
      (cp) => tables.eligible[cp] === 1 && ((tables.rank.get(first(cp)) ?? 0) > 0 || second.has(first(cp))),
    ),
    pieces: [...tables.pieces]
      .toSorted(([a], [b]) => a - b)
      .flatMap(([cp, list]) => list.map((piece, j): [number, number, number] => [cp, j, piece])),
    ccc: [...tables.rank].toSorted(([a], [b]) => a - b),
    pairs: [...tables.pairs]
      .map(([key, y]): [number, number, number] => [Math.floor(key / 0x110000), key % 0x110000, y])
      .toSorted((a, b) => a[0] - b[0] || a[1] - b[1]),
  };
}

export function tagKeyLiterals(rows: TagKeyRows): string {
  const values = (table: string, columns: string, list: number[][]) => {
    const lines: string[] = [];
    let line = "";
    list.forEach((row, i) => {
      const item = `(${row.join(",")})${i === list.length - 1 ? ";" : ","}`;
      if (line.length + item.length > 120) {
        lines.push(line);
        line = "";
      }
      line += (line === "" ? "  " : "") + item;
    });
    lines.push(line);
    return `INSERT INTO ${table} (${columns}) VALUES\n${lines.join("\n")}\n`;
  };
  return [
    values("tag_key_chars", "first, last", rows.chars),
    values("tag_key_triggers", "first, last", rows.triggers),
    values("tag_nfc_pieces", "ch, j, piece", rows.pieces),
    values("tag_nfc_ccc", "ch, rank", rows.ccc),
    values("tag_nfc_pairs", "first, second, composite", rows.pairs),
  ].join("\n");
}

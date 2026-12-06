import {
  REPORT_FOLLOWERS,
  REPORT_HASHTAG_BYTES,
  REPORT_HASHTAG_USES,
  REPORT_TAG_CANDIDATES,
  REPORT_YEAR_STATUSES,
} from "../src/domain/annual-reports";
import { MAX_TAG_LENGTH, TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { toHex } from "../src/platform/hex";

export const YEAR = 2026;
// In the 2026 campaign (December 10 to 31, UTC).
export const IN_CAMPAIGN = Date.UTC(2026, 11, 20, 12);

// The year's id range starts at its first millisecond << 16.
export function idIn(year: number, offset: number | bigint): string {
  return ((BigInt(Date.UTC(year, 0, 1)) << 16n) + BigInt(offset)).toString();
}

export function yearEnd(year: number): string {
  return idIn(year + 1, 0);
}

export type Post = {
  id: string;
  account: string;
  visibility?: "public" | "unlisted" | "private" | "direct" | "limited";
  reblogOf?: string;
  reply?: { id: string | null; account: string | null };
  withdrawn?: boolean;
  replies?: number;
  reblogs?: number;
  favourites?: number;
  tags?: readonly (string | Uint8Array)[];
  poll?: boolean;
};

const utf8 = (text: string) => new TextEncoder().encode(text);

export function insertPost(sql: SqlStorage, post: Post): void {
  sql.exec(
    `INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, reblog_of_id, in_reply_to_uri,
			in_reply_to_id, in_reply_to_account_id, withdrawn, replies_count, reblogs_count, favourites_count)
		VALUES (?1, 'https://kopje.test/ap/o/' || ?1, ?2, ?3, ?4, '2026-06-01T00:00:00.000Z', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    post.id,
    post.account,
    post.visibility ?? "public",
    post.reblogOf === undefined ? "<p>post</p>" : "",
    post.reblogOf ?? null,
    post.reply === undefined ? null : `https://kopje.test/ap/o/${post.reply.id ?? "unknown"}`,
    post.reply?.id ?? null,
    post.reply?.account ?? null,
    post.withdrawn === true ? 1 : 0,
    post.replies ?? 0,
    post.reblogs ?? 0,
    post.favourites ?? 0,
  );
  for (const tag of post.tags ?? []) {
    sql.exec(
      "INSERT INTO status_tags (status_id, name) VALUES (?, CAST(unhex(?) AS TEXT))",
      post.id,
      toHex(typeof tag === "string" ? utf8(tag) : tag),
    );
  }
  if (post.poll === true) {
    sql.exec(
      `INSERT INTO polls (status_id, options, tallies, votes_count, voters_count, expires_at)
			VALUES (?, '["a","b"]', '[0,0]', 0, 0, NULL)`,
      post.id,
    );
  }
}

export function insertAccounts(sql: SqlStorage, count: number, base: bigint): void {
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO accounts (id, uri, username, domain)
		SELECT CAST(?2 + i AS TEXT), 'https://r.example/users/f' || (?2 + i), 'f' || (?2 + i), 'r.example' FROM n`,
    count,
    String(base),
  );
}

export function insertFollows(
  sql: SqlStorage,
  target: string,
  count: number,
  base: bigint,
  state: "accepted" | "pending",
  at: string,
): void {
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO follows (account_id, target_account_id, state, created_at)
		SELECT CAST(?2 + i AS TEXT), ?3, ?4, ?5 FROM n`,
    count,
    String(base),
    target,
    state,
    at,
  );
}

export type WitnessVariant = "admissible-32nd" | "admissible-33rd" | "all-refused";

export type Witness = {
  statuses: number;
  counted: number;
  standalone: number;
  replies: number;
  reblogs: number;
  polls: number;
  uses: number;
  bytes: number;
  refused: number;
  admissible: string | null;
  top: string;
  followers: number;
  followersInYear: number;
  pending: number;
};

const REFUSED_USES = 3;
const ADMISSIBLE_USES = 2;

// Astral characters are four bytes and one character to SQLite.
function nameOf(head: Uint8Array, bytes: number): Uint8Array {
  const astral = utf8("😀");
  const fill = bytes - head.length;
  const quads = Math.floor(fill / 4);
  const out = new Uint8Array(bytes);
  out.set(head, 0);
  for (let i = 0; i < quads; i++) {
    out.set(astral, head.length + 4 * i);
  }
  out.fill(0x61, head.length + 4 * quads);
  if (bytes > TAG_NAME_BYTES || head.length + quads + (fill - 4 * quads) > MAX_TAG_LENGTH) {
    throw new Error(`witness name of ${bytes} bytes is past tagNameSql's bound`);
  }
  return out;
}

// Every cap of src/domain/annual-reports.ts reached at once.
export function buildWitness(
  sql: SqlStorage,
  owner: string,
  other: string,
  variant: WitnessVariant,
  options: { year?: number; followerBase?: bigint } = {},
): Witness {
  const year = options.year ?? YEAR;
  const S = REPORT_YEAR_STATUSES;
  const own = (i: number) => idIn(year, 2 * i);
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO statuses (id, uri, account_id, visibility, content, published_at)
		SELECT CAST(?2 + 2 * i + 1 AS TEXT), 'https://kopje.test/ap/o/' || (?2 + 2 * i + 1), ?3, 'public', '<p>x</p>',
			'2026-06-01T00:00:00.000Z' FROM n`,
    S,
    idIn(year, 0),
    other,
  );
  // Each own row's kind by i % 10: 0 withdrawn, 1-2 a boost, 3-4 a reply, 5 a poll, 6 a self-reply, 7-9 an original.
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO statuses (id, uri, account_id, visibility, content, published_at, reblog_of_id, in_reply_to_uri,
			in_reply_to_id, in_reply_to_account_id, withdrawn)
		SELECT CAST(?2 + 2 * i AS TEXT), 'https://kopje.test/ap/o/' || (?2 + 2 * i), ?3,
			CASE i % 3 WHEN 0 THEN 'private' WHEN 1 THEN 'direct' ELSE 'limited' END,
			CASE WHEN i % 10 IN (1, 2) THEN '' ELSE '<p>x</p>' END, '2026-06-01T00:00:00.000Z',
			CASE WHEN i % 10 IN (1, 2) THEN CAST(?2 + 2 * i + 1 AS TEXT) END,
			CASE WHEN i % 10 IN (3, 4) THEN 'https://kopje.test/ap/o/' || (?2 + 2 * i + 1)
				WHEN i % 10 = 6 THEN 'https://kopje.test/ap/o/self' END,
			CASE WHEN i % 10 IN (3, 4) THEN CAST(?2 + 2 * i + 1 AS TEXT) END,
			CASE WHEN i % 10 IN (3, 4) THEN ?4 WHEN i % 10 = 6 THEN ?3 END,
			CASE WHEN i % 10 = 0 THEN 1 ELSE 0 END
		FROM n`,
    S - 1,
    idIn(year, 0),
    owner,
    other,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
		INSERT INTO polls (status_id, options, tallies, votes_count, voters_count, expires_at)
		SELECT CAST(?2 + 2 * i AS TEXT), '["a","b"]', '[0,0]', 0, 0, NULL FROM n WHERE i % 10 = 5`,
    S - 1,
    idIn(year, 0),
  );
  const top = own(S - 1);
  insertPost(sql, { id: top, account: owner, visibility: "public", reblogs: 1 });
  insertPost(sql, { id: idIn(year, -1), account: owner, visibility: "public", tags: ["outside"] });
  insertPost(sql, { id: yearEnd(year), account: owner, visibility: "public", tags: ["outside"] });
  let counted = 1;
  let standalone = 1;
  let replies = 0;
  let reblogs = 0;
  let polls = 0;
  for (let i = 0; i < S - 1; i++) {
    const kind = i % 10;
    if (kind === 0) {
      continue;
    }
    counted++;
    if (kind === 1 || kind === 2) {
      reblogs++;
    } else if (kind === 3 || kind === 4) {
      replies++;
    } else {
      standalone++;
      polls += kind === 5 ? 1 : 0;
    }
  }
  const tagged: string[] = [];
  for (let i = 0; i < S; i++) {
    if (i % 10 !== 0) {
      tagged.push(own(i));
    }
  }
  const { names, admissible } = witnessNames(variant);
  const rows: [string, Uint8Array][] = names.map((name, k) => [tagged[k % tagged.length]!, name]);
  for (let at = 0; at < rows.length; at += 500) {
    sql.exec(
      `INSERT INTO status_tags (status_id, name)
			SELECT json_extract(value, '$[0]'), CAST(unhex(json_extract(value, '$[1]')) AS TEXT) FROM json_each(?)`,
      JSON.stringify(rows.slice(at, at + 500).map(([id, name]) => [id, toHex(name)])),
    );
  }
  const followers = REPORT_FOLLOWERS;
  const base = options.followerBase ?? 700000000000000000n;
  insertAccounts(sql, 2 * followers, base);
  const inYear = Math.floor(followers / 2);
  const malformed = Math.floor(followers / 10);
  insertFollows(sql, owner, inYear, base, "accepted", `${year}-03-01T00:00:00.000Z`);
  insertFollows(sql, owner, malformed, base + BigInt(inYear), "accepted", "garbage");
  insertFollows(
    sql,
    owner,
    followers - inYear - malformed,
    base + BigInt(inYear + malformed),
    "accepted",
    `${year - 1}-03-01T00:00:00.000Z`,
  );
  insertFollows(sql, owner, followers, base + BigInt(followers), "pending", `${year}-03-01T00:00:00.000Z`);
  return {
    statuses: S,
    counted,
    standalone,
    replies,
    reblogs,
    polls,
    uses: rows.length,
    bytes: rows.reduce((sum, [, name]) => sum + name.length, 0),
    refused: refusedGroups(variant),
    admissible: variant === "admissible-32nd" ? admissible : null,
    top,
    followers,
    followersInYear: inYear,
    pending: followers,
  };
}

function refusedGroups(variant: WitnessVariant): number {
  return variant === "admissible-32nd"
    ? REPORT_TAG_CANDIDATES - 1
    : variant === "admissible-33rd"
      ? REPORT_TAG_CANDIDATES
      : REPORT_TAG_CANDIDATES + 1;
}

export const ADMISSIBLE_HEAD = "kopjeadmissible";

function witnessNames(variant: WitnessVariant): { names: Uint8Array[]; admissible: string } {
  const T = REPORT_HASHTAG_USES;
  const refused = refusedGroups(variant);
  const admissibleUses = variant === "all-refused" ? 1 : ADMISSIBLE_USES;
  const size = (row: number) => Math.floor(REPORT_HASHTAG_BYTES / T) + (row < REPORT_HASHTAG_BYTES % T ? 1 : 0);
  const heads: Uint8Array[] = [];
  for (let g = 0; g < refused; g++) {
    // Refused by listedTagName, admitted by tagNameSql. They sort before the admissible name, so ties keep the order.
    const head =
      g % 2 === 0
        ? utf8(`a${String(g).padStart(3, "0")}\u0000`)
        : new Uint8Array([0x61, 0xff, ...utf8(String(g).padStart(3, "0"))]);
    for (let u = 0; u < REFUSED_USES; u++) {
      heads.push(head);
    }
  }
  for (let u = 0; u < admissibleUses; u++) {
    heads.push(utf8(ADMISSIBLE_HEAD));
  }
  for (let k = heads.length; k < T; k++) {
    heads.push(utf8(`s${k.toString(36)}-`));
  }
  const names: Uint8Array[] = [];
  const firstSize = new Map<string, number>();
  let total = 0;
  heads.forEach((head, row) => {
    const key = toHex(head);
    const bytes = firstSize.get(key) ?? size(row);
    firstSize.set(key, bytes);
    names.push(nameOf(head, bytes));
    total += bytes;
  });
  // The last singleton absorbs the difference, so the sum is exact.
  const last = names.length - 1;
  const lastBytes = names[last]!.length + (REPORT_HASHTAG_BYTES - total);
  names[last] = nameOf(heads[last]!, lastBytes);
  const admissible = names[REFUSED_USES * refused]!;
  return { names, admissible: new TextDecoder().decode(admissible) };
}

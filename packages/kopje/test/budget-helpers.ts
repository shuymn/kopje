import { expect } from "vitest";

import { ANSWER_BYTES, STATUS_ANSWER_BYTES } from "../src/domain/answer-budget";
import { utf8Length } from "../src/platform/dump-format";
import { PROFILE_DESCRIPTION_LIMIT, PROFILE_URL_LIMIT } from "../src/platform/stored-bounds";
import { type ApiHarness, setSetting, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { accountAtCap, statusAtCap } from "./emoji-fixtures";
import { MAX_BIO, maxFields } from "./profile-fixtures";
import { remoteAccount, type SeedStatus, seedStatus } from "./status-helpers";

// Fixtures and walks of the answer budget tests (RES-3).

export const ORIGIN = "https://kopje.test";
// A control character, which JSON escapes to six bytes.
export const C = "\u0001";
export const DAY = 86_400_000;

let sequence = 700_000_000_000_000_000n;
export const nextId = () => String(sequence++);

// A public remote status of about 0.97 MB of JSON, each part at its bound (RES-2): nine pass ANSWER_BYTES. `share`
// divides the content, the choices and the descriptions.
export async function bigStatus(
  h: ApiHarness,
  author: string,
  published: number,
  extra: Partial<Pick<SeedStatus, "tags" | "inReplyToId" | "visibility" | "mentions">> = {},
  share = 1,
): Promise<string> {
  const id = await seedStatus(h.store, {
    accountId: author,
    visibility: "public",
    content: `<p>needle ${C.repeat(19_200 / share)}</p>`,
    published,
    ...extra,
  });
  await sql(h.store, "UPDATE statuses SET emojis = ? WHERE id = ?", JSON.stringify(statusAtCap()), id);
  await sql(
    h.store,
    `INSERT INTO polls (status_id, options, tallies, votes_count, voters_count, expires_at)
		VALUES (?, ?, ?, 0, 0, ?)`,
    id,
    JSON.stringify(Array.from({ length: 100 }, () => C.repeat(1000 / share))),
    JSON.stringify(Array.from({ length: 100 }, () => 0)),
    new Date(NOW + DAY).toISOString(),
  );
  for (let position = 0; position < 4; position++) {
    await sql(
      h.store,
      `INSERT INTO media_attachments (id, account_id, status_id, position, type, url, description)
			VALUES (?, ?, ?, ?, 'image', 'https://remote.example/m.png', ?)`,
      nextId(),
      author,
      id,
      position,
      C.repeat(10_000 / share),
    );
  }
  return id;
}

// About 0.13 MB of JSON: nine pass a public page's WEB_PAGE_BYTES.
export function pageStatus(
  h: ApiHarness,
  author: string,
  published: number,
  extra: Partial<Pick<SeedStatus, "tags" | "inReplyToId" | "visibility" | "mentions">> = {},
): Promise<string> {
  return bigStatus(h, author, published, extra, 8);
}

// Eight items of any status answer at this share fit STATUS_ANSWER_BYTES (7.63-7.66 MB) and one more passes
// ANSWER_BYTES.
export const STATUS_PAGE_SHARE = 1.02;

// One status of about a third of bigStatus's size (`edge`), then eight big ones, which `big` lists in reverse: eight
// leave less than `edge` within STATUS_ANSWER_BYTES and more within ANSWER_BYTES.
export async function statusBudgetEdge(
  make: (i: number, share: number) => Promise<string>,
): Promise<{ big: string[]; edge: string }> {
  const edge = await make(0, 3);
  const big: string[] = [];
  for (let i = 1; i < 9; i++) {
    big.push(await make(i, STATUS_PAGE_SHARE));
  }
  return { big: big.toReversed(), edge };
}

export function expectStatusBudgetCut(name: string, bytes: number, next: number): void {
  const cut = [bytes <= STATUS_ANSWER_BYTES, bytes + next + 1 > STATUS_ANSWER_BYTES, bytes + next + 1 < ANSWER_BYTES];
  expect([name, cut]).toEqual([name, [true, true, true]]);
}

// Each target's url fills PROFILE_URL_LIMIT with quotes a fallback writes as `&quot;`, so each fallback is about 12 KB.
export async function fallbackReports(
  h: ApiHarness,
  admin: { id: string; email: string },
  reporter: string,
  count: number,
): Promise<string[]> {
  await setSetting(h.store, "admin_email", admin.email);
  const target = await remoteAccount(h.store, "reported");
  await sql(
    h.store,
    "UPDATE accounts SET url = ? WHERE id = ?",
    `https://${'"'.repeat(PROFILE_URL_LIMIT - 9)}/`,
    target,
  );
  const rows = await sql<{ id: string }>(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
		INSERT INTO reports (account_id, target_account_id, uri, created_at)
		SELECT ?2, ?3, 'https://kopje.test/flags/' || i, ?4 FROM n ORDER BY i RETURNING CAST(id AS TEXT) AS id`,
    count,
    reporter,
    target,
    new Date(NOW).toISOString(),
  );
  const ids: string[] = [];
  for (const { id } of rows.toSorted((a, b) => Number(a.id) - Number(b.id))) {
    const [row] = await sql<{ id: string }>(
      h.store,
      `INSERT INTO notifications (account_id, type, from_account_id, report_id, created_at)
			VALUES (?, 'admin.report', ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
      admin.id,
      reporter,
      id,
      new Date(NOW).toISOString(),
    );
    ids.push(row!.id);
  }
  return ids;
}

export async function acceptQuote(h: Pick<ApiHarness, "store">, status: string, target: string) {
  return sql(
    h.store,
    `INSERT INTO quotes (status_id, quoted_uri, quoted_status_id, quoted_account_id, state, updated_at)
		SELECT ?1, uri, id, account_id, 'accepted', ?3 FROM statuses WHERE id = ?2`,
    status,
    target,
    new Date(NOW).toISOString(),
  );
}

export type Answer<T> = {
  status: number;
  bytes: number;
  body: T;
  next: string | null;
  prev: string | null;
  link: string | null;
};

export async function answer<T = { id: string }[]>(h: ApiHarness, path: string, token?: string): Promise<Answer<T>> {
  const response = await h.request(path, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  const link = (rel: string) => {
    const url = new RegExp(`<([^>]+)>; rel="${rel}"`).exec(response.headers.get("link") ?? "")?.[1];
    return url === undefined ? null : `${new URL(url).pathname}${new URL(url).search}`;
  };
  return {
    status: response.status,
    bytes: utf8Length(text),
    body: JSON.parse(text) as T,
    next: link("next"),
    prev: link("prev"),
    link: response.headers.get("link"),
  };
}

export type Walked = { ids: string[]; pages: { shown: string[]; bytes: number; cursor: string | null }[] };

// `next` is older, newest first; `prev` newer, each page newest first, collected oldest first.
export async function walk(h: ApiHarness, path: string, rel: "next" | "prev", token?: string): Promise<Walked> {
  return walkPages<{ id: string }[]>(h, path, rel, token, (body) => body.map((item) => item.id), 40);
}

export async function walkPages<T>(
  h: ApiHarness,
  path: string,
  rel: "next" | "prev",
  token: string | undefined,
  shownOf: (body: T) => string[],
  pages: number,
  each: (body: T) => void = () => {},
): Promise<Walked> {
  const walked: Walked = { ids: [], pages: [] };
  for (let at: string | null = path; at !== null;) {
    const page: Answer<T> = await answer<T>(h, at, token);
    expect(page.status).toBe(200);
    expect(page.bytes).toBeLessThanOrEqual(ANSWER_BYTES);
    const shown = shownOf(page.body);
    if (shown.length === 0) {
      break;
    }
    const link: string | null = page[rel];
    const cursor =
      link === null ? null : new URLSearchParams(link.split("?")[1]).get(rel === "next" ? "max_id" : "min_id");
    walked.pages.push({ shown, bytes: page.bytes, cursor });
    each(page.body);
    walked.ids.push(...(rel === "next" ? shown : shown.toReversed()));
    at = link;
    expect(walked.pages.length).toBeLessThan(pages);
  }
  return walked;
}

// Its link carries its last item's cursor alone, the other bound dropped as Mastodon's pagination_params drops it.
export async function expectByteCutFirstPage(
  h: ApiHarness,
  name: string,
  path: string,
  rel: "next" | "prev",
  token: string,
  expected: readonly string[],
  size: number,
  cursorOf: (id: string) => string = (id) => id,
): Promise<void> {
  const page: Answer<{ id: string }[]> = await answer(h, path, token);
  expect(page.bytes).toBeLessThanOrEqual(ANSWER_BYTES);
  const shown = page.body.map((item) => item.id);
  const traversal = rel === "next" ? shown : shown.toReversed();
  expect([name, traversal]).toEqual([name, expected.slice(0, traversal.length)]);
  expect([name, traversal.length < expected.length, page.bytes + size + 1 > ANSWER_BYTES]).toEqual([name, true, true]);
  const link = page[rel];
  const params = [...new URLSearchParams(link?.split("?")[1] ?? "").keys()].filter((key) => key.endsWith("_id"));
  expect([name, params]).toEqual([name, [rel === "next" ? "max_id" : "min_id"]]);
  const cursor = new URLSearchParams(link!.split("?")[1]).get(params[0]!);
  expect([name, cursor]).toEqual([name, cursorOf(traversal.at(-1)!)]);
}

export function expectByteCutWalk(
  name: string,
  walked: Walked,
  expected: readonly string[],
  rel: "next" | "prev",
  size: number,
  cursorOf: (id: string) => string = (id) => id,
): void {
  expect([name, walked.ids]).toEqual([name, expected]);
  const cut = walked.pages.filter((page) => page.bytes + size + 1 > ANSWER_BYTES);
  expect([name, cut.length]).not.toEqual([name, 0]);
  for (const page of cut) {
    const last = rel === "next" ? page.shown.at(-1)! : page.shown[0]!;
    expect([name, page.cursor]).toEqual([name, cursorOf(last)]);
  }
}

// Each at its bounds (RES-2), about 123 KB of JSON.
export async function maximalAccounts(h: ApiHarness, prefix: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = await remoteAccount(h.store, `${prefix}${String(i).padStart(3, "0")}`);
    await sql(
      h.store,
      `UPDATE accounts SET note = ?, display_name = ?, raw = ?, emojis = ?, avatar_description = ?5,
				header_description = ?5 WHERE id = ?6`,
      MAX_BIO,
      C.repeat(2048),
      JSON.stringify({ type: "Person", attachment: maxFields() }),
      JSON.stringify(accountAtCap()),
      C.repeat(PROFILE_DESCRIPTION_LIMIT),
      id,
    );
    ids.push(id);
  }
  return ids.toSorted();
}

let mentioned = 650_000_000_000_000_000n;

// About 2.4 MB of JSON, past REPORT_STATUS_BYTES.
export async function hugeStatus(h: ApiHarness, author: string, published: number): Promise<string> {
  const quoted = await bigStatus(h, author, published - 1000);
  const id = await bigStatus(h, author, published);
  await acceptQuote(h, id, quoted);
  const base = mentioned;
  mentioned += 1000n;
  await sql(
    h.store,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
		INSERT INTO accounts (id, uri, username, domain, url)
		SELECT printf('%018d', CAST(?1 AS INTEGER) + i), 'https://mentioned.example/users/' || ?1 || '-' || i,
			'm' || i, 'mentioned.example', ?2 || i FROM n`,
    String(base),
    `https://mentioned.example/@${"u".repeat(2000)}`,
  );
  await sql(
    h.store,
    `INSERT INTO status_mentions (status_id, account_id, silent, requires_mention, author_id)
		SELECT ?1, id, 0, 0, ?2 FROM accounts WHERE id > printf('%018d', CAST(?3 AS INTEGER))
			AND id <= printf('%018d', CAST(?3 AS INTEGER) + 200)`,
    id,
    author,
    String(base),
  );
  return id;
}

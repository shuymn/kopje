import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { jsonBytes, STATUS_ANSWER_BYTES } from "../src/domain/answer-budget";
import {
  GROUP_ADMISSION_CANDIDATES,
  GROUP_ADMISSION_VISITS,
  GROUP_COUNT,
  GROUP_WALK,
  listGroupedNotifications,
  VISIT_CANDIDATES,
} from "../src/domain/notification-groups";
import { sha256Hex } from "../src/security/tokens";
import { type ApiHarness, sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import {
  acceptQuote,
  type Answer,
  answer,
  bigStatus,
  STATUS_PAGE_SHARE,
  expectByteCutWalk,
  fallbackReports,
  maximalAccounts,
  ORIGIN,
  walkPages,
} from "./budget-helpers";
import { observedSql, remoteAccounts, watchedCursor } from "./read-helpers";
import { community, mute, remoteAccount, seedStatus, type User } from "./status-helpers";

// RES-3.

type Group = {
  group_key: string;
  notifications_count: number;
  most_recent_notification_id: number;
  page_min_id: string;
  page_max_id: string;
  sample_account_ids: string[];
};

type Grouped = {
  accounts: { id: string }[];
  partial_accounts?: { id: string }[];
  statuses: { id: string }[];
  notification_groups: Group[];
};

async function favourite(h: ApiHarness, recipient: string, from: string, status: string): Promise<string> {
  const [row] = await sql<{ id: string }>(
    h.store,
    `INSERT INTO notifications (account_id, type, from_account_id, status_id, created_at, group_key)
		VALUES (?, 'favourite', ?, ?, ?, ?) RETURNING CAST(id AS TEXT) AS id`,
    recipient,
    from,
    status,
    new Date(NOW).toISOString(),
    `favourite-${status}-1`,
  );
  return row!.id;
}

async function hidden(h: ApiHarness, recipient: string, from: string, count: number): Promise<void> {
  await sql(
    h.store,
    `INSERT INTO notifications (account_id, type, from_account_id, created_at)
		WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?4 - 1)
		SELECT ?1, 'hidden' || i, ?2, ?3 FROM n`,
    recipient,
    from,
    new Date(NOW).toISOString(),
    count,
  );
}

async function walkGroups(h: ApiHarness, path: string, rel: "next" | "prev", token: string) {
  const groups: Group[][] = [];
  const walked = await walkPages<Grouped>(
    h,
    path,
    rel,
    token,
    (body) => body.notification_groups.map((group) => String(group.most_recent_notification_id)),
    20,
    (body) => groups.push(body.notification_groups),
  );
  return { ...walked, groups };
}

async function groupBytes(h: ApiHarness, user: User, key: string): Promise<number> {
  return (await answer<unknown>(h, `/api/v2/notifications/${key}`, user.token)).bytes;
}

async function markers(h: ApiHarness, user: User) {
  return (await answer<unknown>(h, "/api/v1/markers?timeline[]=notifications", user.token)).body;
}

describe("grouped notifications within STATUS_ANSWER_BYTES (RES-3)", () => {
  it("walk every group once in both directions, cut by bytes before a walk continuation too", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    const muted = await remoteAccount(h.store, "muted");
    await mute(h.store, alice.id, muted);
    // Ten groups, more hidden notifications than a walk reads, ten groups.
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      if (i === 10) {
        await hidden(h, alice.id, muted, GROUP_WALK + 100);
      }
      ids.push(await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - (20 - i) * 60_000)));
    }
    const [first] = await sql<{ status_id: string }>(
      h.store,
      "SELECT status_id FROM notifications WHERE id = ?",
      ids[0]!,
    );
    const size = await groupBytes(h, alice, `favourite-${first!.status_id}-1`);
    const unread = await answer<{ count: number }>(h, "/api/v2/notifications/unread_count", alice.token);
    const marked = await markers(h, alice);
    const newest = ids.toReversed();
    const older = await walkGroups(h, "/api/v2/notifications?limit=20", "next", alice.token);
    expectByteCutWalk("grouped", older, newest, "next", size);
    const newer = await walkGroups(h, "/api/v2/notifications?limit=20&min_id=0", "prev", alice.token);
    expectByteCutWalk("grouped", newer, ids, "prev", size);
    for (const walked of [older, newer]) {
      expect(walked.pages[0]!.shown.length).toBeLessThan(10);
      const second = walked.pages[1]!;
      expect(second.shown.length + walked.pages[0]!.shown.length).toBe(10);
      expect(second.cursor).not.toBe(walked === older ? second.shown.at(-1) : second.shown[0]);
    }
    for (const group of older.groups.flat()) {
      expect(group.page_min_id).toBe(String(group.most_recent_notification_id));
      expect(group.page_max_id).toBe(String(group.most_recent_notification_id));
    }
    expect(await answer(h, "/api/v2/notifications/unread_count", alice.token)).toMatchObject({ body: unread.body });
    expect(unread.body.count).toBe(10);
    expect(await markers(h, alice)).toEqual(marked);
  }, 600_000);

  it("admits each group with its fallback: a page that fits without them is cut with them", async () => {
    const h = await community(["owner", "alice"]);
    const { owner, alice } = h.users;
    const reports = 56;
    const [report] = await fallbackReports(h, { id: owner.id, email: "owner@example.com" }, alice.id, reports);
    const fan = await remoteAccount(h.store, "fan");
    let added = 0;
    const more = async () => {
      added += 1;
      await favourite(h, owner.id, fan, await bigStatus(h, owner.id, NOW - 60_000 * (100 - added), {}, 2));
    };
    const pageOf = (query: string) =>
      answer<
        Omit<Grouped, "notification_groups"> & { notification_groups: (Group & { type: string; fallback?: unknown })[] }
      >(h, `/api/v2/notifications?limit=80${query}`, owner.token);
    await more();
    const one = (await pageOf("")).bytes;
    await more();
    const big = (await pageOf("")).bytes - one;
    const groupOf = async (query: string) =>
      (await answer<Grouped>(h, `/api/v2/notifications/ungrouped-${report!}${query}`, owner.token)).body
        .notification_groups[0]!;
    const shown = await groupOf("?supported_types[]=mention");
    const fallbacks = reports * (jsonBytes(shown) - jsonBytes(await groupOf("")));
    const k = Array.from({ length: 80 - reports - 1 }, (_, i) => i + 2).find(
      (n) => one + (n - 1) * big <= STATUS_ANSWER_BYTES && one + (n - 1) * big + fallbacks > STATUS_ANSWER_BYTES,
    );
    expect(k).toBeDefined();
    while (added < k!) {
      await more();
    }
    const whole = await pageOf("");
    expect(whole.body.notification_groups).toHaveLength(k! + reports);
    expect(whole.bytes).toBeLessThanOrEqual(STATUS_ANSWER_BYTES);
    for (const expandAccounts of ["full", "partial_avatars"]) {
      const cut = await pageOf(`&expand_accounts=${expandAccounts}&supported_types[]=mention`);
      const groups = cut.body.notification_groups;
      expect(cut.bytes, expandAccounts).toBeLessThanOrEqual(STATUS_ANSWER_BYTES);
      expect(groups.length, expandAccounts).toBeLessThan(k! + reports);
      expect(groups.map((group) => group.group_key)).toEqual(
        whole.body.notification_groups.slice(0, groups.length).map((group) => group.group_key),
      );
      expect(
        groups.filter((group) => group.type === "admin.report").every((group) => group.fallback !== undefined),
      ).toBe(true);
    }
  }, 300_000);

  it("continue from discovery positions with interleaved groups, the range fixed by the groups kept", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fans = await Promise.all(["f1", "f2", "f3", "f4"].map((name) => remoteAccount(h.store, name)));
    const big = async (minutes: number) => bigStatus(h, alice.id, NOW - minutes * 60_000);
    // Six groups below, then C, A, B, A again (A@100, B@95, A@90, C@80 from the newest), and six groups above: eight
    // groups of about 0.97 MB fit, the ninth does not.
    const pad = async () => favourite(h, alice.id, fans[0]!, await big(100));
    for (let i = 0; i < 6; i++) {
      await pad();
    }
    const [a, b, c] = [await big(90), await big(90), await big(90)];
    const c80 = await favourite(h, alice.id, fans[0]!, c);
    const a90 = await favourite(h, alice.id, fans[1]!, a);
    const b95 = await favourite(h, alice.id, fans[2]!, b);
    const a100 = await favourite(h, alice.id, fans[3]!, a);
    for (let i = 0; i < 6; i++) {
      await pad();
    }
    const groupOf = (page: Grouped, status: string) =>
      page.notification_groups.find((group) => group.group_key === `favourite-${status}-1`);
    const down = await answer<Grouped>(h, "/api/v2/notifications?limit=20", alice.token);
    expect(down.body.notification_groups).toHaveLength(8);
    expect(groupOf(down.body, c)).toBeUndefined();
    expect(groupOf(down.body, a)).toMatchObject({
      notifications_count: 2,
      page_max_id: a100,
      page_min_id: a100,
      most_recent_notification_id: Number(a100),
    });
    expect(down.next).toContain(`max_id=${b95}`);
    const below = await answer<Grouped>(h, down.next!, alice.token);
    expect(groupOf(below.body, a)).toMatchObject({ notifications_count: 1, page_max_id: a90 });
    expect(groupOf(below.body, c)).toBeDefined();
    const up = await answer<Grouped>(h, "/api/v2/notifications?limit=20&min_id=0", alice.token);
    expect(up.body.notification_groups).toHaveLength(8);
    expect(groupOf(up.body, b)).toBeUndefined();
    expect(groupOf(up.body, a)).toMatchObject({ notifications_count: 1, page_max_id: a90, page_min_id: a90 });
    expect(up.prev).toContain(`min_id=${a90}`);
    expect(groupOf(up.body, c)).toMatchObject({ page_max_id: c80 });
    const above = await answer<Grouped>(h, up.prev!, alice.token);
    expect(groupOf(above.body, b)).toMatchObject({ page_max_id: b95 });
    expect(groupOf(above.body, a)).toMatchObject({ notifications_count: 2, page_max_id: a100 });
    for (const page of [down, below, up, above]) {
      expect(page.bytes).toBeLessThanOrEqual(STATUS_ANSWER_BYTES);
    }
  }, 300_000);

  it("drops the last groups when the range of the groups kept samples larger accounts", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    const large = await maximalAccounts(h, "large", 8);
    const small = await Promise.all(Array.from({ length: 8 }, (_, i) => remoteAccount(h.store, `small${i}`)));
    const a = await bigStatus(h, alice.id, NOW - 60_000);
    // A's seven oldest favourites, from large accounts, lie below min_id; then seven groups, A's eighth large
    // favourite, a group B, and eight favourites of A from small accounts.
    let min = "";
    for (const account of large.slice(0, 7)) {
      min = await favourite(h, alice.id, account, a);
    }
    const pads: string[] = [];
    for (let i = 0; i < 7; i++) {
      pads.push(await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - 120_000)));
    }
    await favourite(h, alice.id, large[7]!, a);
    await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - 120_000));
    for (const account of small) {
      await favourite(h, alice.id, account, a);
    }
    const up = await answer<Grouped>(h, `/api/v2/notifications?limit=20&min_id=${min}`, alice.token);
    expect(up.body.notification_groups.map((group) => String(group.most_recent_notification_id))).toEqual(
      pads.toReversed(),
    );
    expect(up.prev).toContain(`min_id=${pads.at(-1)!}`);
    expect(up.bytes).toBeLessThanOrEqual(STATUS_ANSWER_BYTES);
  }, 300_000);

  it("answers its first group alone after two passes over the kept groups still do not fit", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    const large = await maximalAccounts(h, "large", 8);
    const small = await Promise.all(Array.from({ length: 8 }, (_, i) => remoteAccount(h.store, `small${i}`)));
    // A (about 1.94 MB) and B (small). Below min_id, seven large favourites of each; above it, six groups of about 0.95
    // MB, A's eighth large and eight small, B's eighth large, a group C, and eight small of B.
    const a = await bigStatus(h, alice.id, NOW - 60_000);
    await acceptQuote(h, a, await bigStatus(h, alice.id, NOW - 90_000));
    const b = await seedStatus(h.store, { accountId: alice.id, visibility: "public" });
    let min = "";
    for (const account of large.slice(0, 7)) {
      await favourite(h, alice.id, account, a);
      min = await favourite(h, alice.id, account, b);
    }
    const pads: string[] = [];
    for (let i = 0; i < 6; i++) {
      pads.push(await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - 120_000, {}, STATUS_PAGE_SHARE)));
    }
    await favourite(h, alice.id, large[7]!, a);
    for (const account of small) {
      await favourite(h, alice.id, account, a);
    }
    await favourite(h, alice.id, large[7]!, b);
    await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - 120_000));
    for (const account of small) {
      await favourite(h, alice.id, account, b);
    }
    const up = await answer<Grouped>(h, `/api/v2/notifications?limit=20&min_id=${min}`, alice.token);
    expect(up.body.notification_groups.map((group) => String(group.most_recent_notification_id))).toEqual([pads[0]]);
    expect(up.body.notification_groups[0]).toMatchObject({ page_min_id: pads[0], page_max_id: pads[0] });
    expect(up.prev).toContain(`min_id=${pads[0]!}`);
    const next = await answer<Grouped>(h, up.prev!, alice.token);
    expect(String(next.body.notification_groups.at(-1)!.most_recent_notification_id)).toBe(pads[1]);
  }, 300_000);

  it("refunds a partial account a later group promotes, so a page that fits only with the refund is whole", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    const [x, y] = await maximalAccounts(h, "promoted", 2);
    // G1 (x, then y), eight groups of about 0.92 MB, a group T whose poll tunes the answer's size, and G2 (x alone).
    const s1 = await seedStatus(h.store, { accountId: alice.id, visibility: "public" });
    await favourite(h, alice.id, x!, s1);
    await favourite(h, alice.id, y!, s1);
    for (let i = 0; i < 8; i++) {
      await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - 120_000, {}, 1.06));
    }
    const tuner = await bigStatus(h, alice.id, NOW - 120_000);
    const options = (texts: string[]) =>
      sql(h.store, "UPDATE polls SET options = ? WHERE status_id = ?", JSON.stringify(texts), tuner);
    await options(Array.from({ length: 100 }, () => ""));
    await sql(h.store, "UPDATE statuses SET content = '<p>t</p>' WHERE id = ?", tuner);
    await sql(h.store, "DELETE FROM media_attachments WHERE status_id = ?", tuner);
    await favourite(h, alice.id, fan, tuner);
    const s2 = await seedStatus(h.store, { accountId: alice.id, visibility: "public" });
    await favourite(h, alice.id, x!, s2);
    await sql(h.store, "UPDATE statuses SET emojis = NULL");
    await sql(h.store, "UPDATE accounts SET emojis = NULL");
    const path = "/api/v2/notifications?limit=20&min_id=0&expand_accounts=partial_avatars";
    const groupsOf = (page: Answer<Grouped>) => page.body.notification_groups.map((group) => group.group_key);
    const before = await answer<Grouped>(h, path, alice.token);
    expect(groupsOf(before)).toContain(`favourite-${s2}-1`);
    const alone = await answer<Grouped>(
      h,
      "/api/v2/notifications?limit=2&min_id=0&expand_accounts=partial_avatars",
      alice.token,
    );
    const partial = jsonBytes(alone.body.partial_accounts!.find((account) => account.id === x));
    // Each choice's title adds its JSON bytes (six for a control character, one for ASCII).
    const delta = STATUS_ANSWER_BYTES - 100 - before.bytes;
    expect(delta).toBeGreaterThan(0);
    expect(delta).toBeLessThan(100 * 6 * 1_000);
    const each = Math.floor(delta / 100);
    const title = (bytes: number) => "\u0001".repeat(Math.floor(bytes / 6)) + "x".repeat(bytes % 6);
    await options(Array.from({ length: 100 }, (_, i) => title(each + (i === 0 ? delta - 100 * each : 0))));
    const after = await answer<Grouped>(h, path, alice.token);
    expect(after.bytes).toBe(STATUS_ANSWER_BYTES - 100);
    expect(after.bytes + partial + 1).toBeGreaterThan(STATUS_ANSWER_BYTES);
    expect(groupsOf(after)).toEqual(groupsOf(before));
    expect(after.body.accounts.map((account) => account.id)).toContain(x);
    expect(after.body.partial_accounts!.map((account) => account.id)).not.toContain(x);
  }, 300_000);

  it("reads one group's status at a time", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    for (let i = 0; i < 4; i++) {
      await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - (10 - i) * 60_000));
    }
    const tokenHash = await sha256Hex(alice.token);
    const most = await runInDurableObject(h.store, (_instance, state) => {
      let largest = 0;
      const counting = observedSql(state.storage.sql, (rows) => {
        largest = Math.max(largest, rows.filter((row) => "content" in row && !("poll_id" in row)).length);
      });
      listGroupedNotifications.run(counting, {
        credential: { tokenHash, scope: "read:notifications", now: NOW },
        page: { limit: 20 },
        types: [],
        excludeTypes: [],
        groupedTypes: null,
        includeFiltered: false,
        expandAccounts: "full",
        present: { origin: ORIGIN },
      } as never);
      return largest;
    });
    expect(most).toBe(1);
  }, 300_000);

  it("moves a partial account to the accounts when a later group shows it first", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const [x, y] = await maximalAccounts(h, "sampled", 2);
    const s1 = await bigStatus(h, alice.id, NOW - 60_000);
    const s2 = await bigStatus(h, alice.id, NOW - 120_000);
    const g2 = await favourite(h, alice.id, x!, s2);
    await favourite(h, alice.id, x!, s1);
    await favourite(h, alice.id, y!, s1);
    const partial = await answer<Grouped>(h, "/api/v2/notifications?expand_accounts=partial_avatars", alice.token);
    expect(partial.body.notification_groups.map((group) => group.sample_account_ids)).toEqual([[y, x], [x]]);
    expect(partial.body.accounts.map((account) => account.id)).toEqual([y, x]);
    expect(partial.body.partial_accounts).toEqual([]);
    const full = await answer<Grouped>(h, "/api/v2/notifications", alice.token);
    expect(full.body.accounts.map((account) => account.id)).toEqual([y, x]);
    expect(full.body).not.toHaveProperty("partial_accounts");
    const only = await answer<Grouped & { partial_accounts: Record<string, unknown>[] }>(
      h,
      `/api/v2/notifications?expand_accounts=partial_avatars&since_id=${g2}`,
      alice.token,
    );
    expect(only.body.notification_groups).toHaveLength(1);
    expect(only.body.partial_accounts.map((account) => Object.keys(account).toSorted())).toEqual([
      ["acct", "avatar", "avatar_description", "avatar_static", "bot", "id", "locked", "url"],
    ]);
  }, 300_000);
});

// RES-7.

const MOST = { candidates: GROUP_ADMISSION_CANDIDATES + VISIT_CANDIDATES, visits: GROUP_ADMISSION_VISITS + 1 };

type PageInput = { limit: number; minId?: string; maxId?: string };

type GroupWork = {
  walk: number;
  candidates: number;
  visits: number;
  visited: string[];
  groups: string[];
  output: unknown;
};

async function groupWork(
  h: ApiHarness,
  user: User,
  page: PageInput,
  expandAccounts: "full" | "partial_avatars",
): Promise<GroupWork> {
  const tokenHash = await sha256Hex(user.token);
  return runInDurableObject(h.store, (_instance, state) => {
    const work = { walk: 0, candidates: 0, visits: 0, visited: [] as string[] };
    const window = "SELECT CAST(n.id AS TEXT) AS id FROM main.notifications n INDEXED BY ";
    const real = state.storage.sql;
    const counting = {
      exec: (query: string, ...params: SqlStorageValue[]) =>
        watchedCursor(
          real.exec(query, ...params),
          () => {},
          (rows) => {
            if (!query.includes(window)) {
              return;
            }
            if (!query.includes(`${window}notifications_group`)) {
              work.walk += rows.length;
              return;
            }
            work.candidates += rows.length;
            if (query.includes("ORDER BY n.id DESC")) {
              work.visits += 1;
              work.visited.push(params[2] as string);
            }
          },
        ),
    } as unknown as SqlStorage;
    const result = listGroupedNotifications.run(counting, {
      credential: { tokenHash, scope: "read:notifications", now: NOW },
      page,
      types: [],
      excludeTypes: [],
      groupedTypes: null,
      includeFiltered: false,
      expandAccounts,
      present: { origin: ORIGIN },
    } as never) as { value: { notification_groups: Group[] } };
    const groups = result.value.notification_groups.map((group) => String(group.most_recent_notification_id));
    return { ...work, groups, output: result.value };
  });
}

// Within the walk's bound and the page's budget.
function expectWithinBudget(work: GroupWork) {
  expect(work.walk).toBeLessThanOrEqual(GROUP_WALK);
  expect(work.candidates).toBeLessThanOrEqual(MOST.candidates);
  expect(work.visits).toBeLessThanOrEqual(MOST.visits);
}

// The filter text allowance stays the requested page's, so this holds where no filtered text is cut by it.
async function expectAsLimit(
  h: ApiHarness,
  user: User,
  page: PageInput,
  expandAccounts: "full" | "partial_avatars",
  cut: GroupWork,
) {
  const limited = await groupWork(h, user, { ...page, limit: cut.groups.length }, expandAccounts);
  expect(limited.visits).toBe(cut.groups.length);
  expect(cut.output).toEqual(limited.output);
}

async function newestId(h: ApiHarness): Promise<string> {
  const [row] = await sql<{ id: string }>(h.store, "SELECT CAST(max(id) AS TEXT) AS id FROM notifications");
  return row!.id;
}

async function manyAccounts(h: ApiHarness, count: number): Promise<string> {
  const base = 510_000_000_000_000_000n;
  await remoteAccounts(h, 1, count, base);
  const [row] = await sql<{ domain: string }>(h.store, "SELECT domain FROM accounts WHERE id = ?", String(base));
  return row!.domain;
}

// R15.
async function muteAll(h: ApiHarness, viewer: User, domain: string) {
  await sql(
    h.store,
    "INSERT INTO mutes (account_id, target_account_id) SELECT ?, id FROM accounts WHERE domain = ?",
    viewer.id,
    domain,
  );
}

async function favouritesFrom(
  h: ApiHarness,
  viewer: User,
  domain: string,
  statuses: readonly string[],
  count: number,
  offset = 0,
) {
  for (const status of statuses) {
    await sql(
      h.store,
      `INSERT INTO notifications (account_id, type, from_account_id, status_id, created_at, group_key)
			SELECT ?1, 'favourite', id, ?2, ?3, ?4 FROM accounts WHERE domain = ?5 ORDER BY id LIMIT ?6 OFFSET ?7`,
      viewer.id,
      status,
      new Date(NOW).toISOString(),
      `favourite-${status}-1`,
      domain,
      count,
      offset,
    );
  }
}

async function smallStatuses(h: ApiHarness, viewer: User, count: number, content?: string): Promise<string[]> {
  const statuses: string[] = [];
  for (let i = 0; i < count; i++) {
    statuses.push(
      await seedStatus(h.store, {
        accountId: viewer.id,
        visibility: "public",
        ...(content === undefined ? {} : { content }),
      }),
    );
  }
  return statuses;
}

// Each group's newest is one from a fan; the rest are muted (R15) and older than every group's newest.
async function headedGroups(
  h: ApiHarness,
  viewer: User,
  count: number,
  members: number,
  hidden: boolean,
  content?: string,
) {
  const domain = await manyAccounts(h, members);
  if (hidden) {
    await muteAll(h, viewer, domain);
  }
  const statuses = await smallStatuses(h, viewer, count, content);
  await favouritesFrom(h, viewer, domain, statuses, members);
  const below = await newestId(h);
  const fan = await remoteAccount(h.store, "fan");
  const heads: string[] = [];
  for (const status of statuses) {
    heads.push(await favourite(h, viewer.id, fan, status));
  }
  return { heads, below };
}

// As the pre-check of each read allows.
function admissible(perVisit: number): number {
  return Math.floor((GROUP_ADMISSION_CANDIDATES - GROUP_COUNT) / perVisit) + 1;
}

describe("grouped notifications within one work budget (RES-7)", () => {
  it("answers whole a page whose reads fit the budget", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // 6,040 candidates in all, read 400 at a time.
    const { heads, below } = await headedGroups(h, alice, 40, 149, false);
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      for (const page of [{ limit: 40 }, { limit: 40, minId: below }]) {
        const work = await groupWork(h, alice, page, expandAccounts);
        expectWithinBudget(work);
        expect([work.visits, work.candidates, work.groups.length]).toEqual([40, 40 * 151, heads.length]);
      }
    }
  }, 300_000);

  it.each([
    ["150 favourites", 149, false],
    ["GROUP_COUNT, all but the newest hidden", GROUP_COUNT - 1, true],
  ] as const)(
    "keeps the groups a cut pass admitted when its reads hold for them, in both directions (80 groups of %s)",
    async (_name, members, hidden) => {
      const h = await community(["alice"]);
      const { alice } = h.users;
      const { heads, below } = await headedGroups(h, alice, 80, members, hidden);
      const kept = admissible(members + 2);
      expect(kept).toBeLessThan(heads.length);
      for (const expandAccounts of ["full", "partial_avatars"] as const) {
        for (const [page, expected] of [
          [{ limit: 80 }, heads.slice(-kept).toReversed()],
          [{ limit: 80, minId: below }, heads.slice(0, kept).toReversed()],
        ] as const) {
          const work = await groupWork(h, alice, page, expandAccounts);
          expectWithinBudget(work);
          expect([work.visits, work.candidates, work.groups]).toEqual([kept, kept * (members + 2), expected]);
          await expectAsLimit(h, alice, page, expandAccounts, work);
        }
      }
    },
    300_000,
  );

  it("falls back to the first group when the reads do not hold for a shorter page, in both directions", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // Newest first, the last group's oldest lies below a shorter page; oldest first, its newer favourite above it.
    const domain = await manyAccounts(h, GROUP_COUNT - 2);
    await muteAll(h, alice, domain);
    const statuses = await smallStatuses(h, alice, 20);
    await favouritesFrom(h, alice, domain, statuses, GROUP_COUNT - 2);
    const below = await newestId(h);
    const [older, newer] = [await remoteAccount(h.store, "older"), await remoteAccount(h.store, "newer")];
    const pairs: [string, string][] = [];
    for (const status of statuses) {
      pairs.push([await favourite(h, alice.id, older, status), await favourite(h, alice.id, newer, status)]);
    }
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      for (const [page, first] of [
        [{ limit: 20 }, pairs.at(-1)![1]],
        [{ limit: 20, minId: below }, pairs[0]![0]],
      ] as const) {
        const work = await groupWork(h, alice, page, expandAccounts);
        expectWithinBudget(work);
        expect(work.visits).toBeGreaterThan(1);
        expect(work.visited.at(-1)).toBe(work.visited[0]);
        expect(work.groups).toEqual([first]);
        await expectAsLimit(h, alice, page, expandAccounts, work);
      }
    }
  }, 300_000);

  it("matches the kept statuses' filters within the requested page's text allowance", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // "early" near the start and "needle" near 5,500: over eighty statuses MAX_FILTER_REQUEST_TEXT matches each on its
    // first 5,000, over fifteen on the whole.
    const text = `early ${"x".repeat(5_500)} needle ${"y".repeat(500)}`;
    const { heads } = await headedGroups(h, alice, 80, GROUP_COUNT - 1, true, `<p>${text}</p>`);
    // A filter reports its leftmost match, so each keyword has a filter of its own.
    for (const keyword of ["early", "needle"]) {
      await h.request("/api/v2/filters", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.token}`, "content-type": "application/json" },
        body: JSON.stringify({ title: keyword, context: ["notifications"], keywords_attributes: [{ keyword }] }),
      });
    }
    type Filtered = { statuses: { filtered?: { keyword_matches: string[] | null }[] }[] };
    const matches = (output: unknown) =>
      (output as Filtered).statuses.map((status) =>
        (status.filtered ?? []).flatMap((each) => each.keyword_matches ?? []),
      );
    const kept = admissible(GROUP_COUNT + 1);
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      const work = await groupWork(h, alice, { limit: 80 }, expandAccounts);
      expect(work.groups).toEqual(heads.slice(-kept).toReversed());
      expect(matches(work.output)).toEqual(Array.from({ length: kept }, () => ["early"]));
      const limited = await groupWork(h, alice, { limit: kept }, expandAccounts);
      expect(matches(limited.output)).toEqual(Array.from({ length: kept }, () => ["early", "needle"]));
    }
  }, 300_000);

  it("keeps the accounts as the kept groups alone show them, when a dropped group showed one whole", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // Newest first, the pass admits fifteen; the fifteenth's oldest moves on a page that ends at it, so it is dropped.
    const domain = await manyAccounts(h, GROUP_COUNT - 1);
    await muteAll(h, alice, domain);
    const statuses = await smallStatuses(h, alice, 80);
    await favouritesFrom(h, alice, domain, statuses, GROUP_COUNT - 1);
    const [fan, x, y] = [
      await remoteAccount(h.store, "fan"),
      await remoteAccount(h.store, "x"),
      await remoteAccount(h.store, "y"),
    ];
    for (const [i, status] of statuses.entries()) {
      if (i === 65) {
        await favourite(h, alice.id, y, status);
        await favourite(h, alice.id, x, status);
      } else {
        await favourite(h, alice.id, fan, status);
      }
      if (i === 66) {
        await favourite(h, alice.id, x, statuses[79]!);
      }
    }
    const work = await groupWork(h, alice, { limit: 80 }, "partial_avatars");
    expectWithinBudget(work);
    expect([work.visits, work.groups.length]).toEqual([15, 14]);
    const output = work.output as Grouped & { partial_accounts: { id: string }[] };
    expect(output.notification_groups[0]!.sample_account_ids).toContain(x);
    expect(output.partial_accounts.map((account) => account.id)).toContain(x);
    expect(output.accounts.map((account) => account.id)).not.toContain(x);
    await expectAsLimit(h, alice, { limit: 80 }, "partial_avatars", work);
  }, 300_000);

  it("keeps no group, oldest first, whose members were read from a hidden candidate above the shorter page", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // Group 5's GROUP_COUNT window holds a hidden one over the walk's range (count 1), the shown one over a shorter
    // page (count 2).
    const domain = await manyAccounts(h, GROUP_COUNT - 1);
    await muteAll(h, alice, domain);
    const statuses = await smallStatuses(h, alice, 80);
    const old = await remoteAccount(h.store, "old");
    await favourite(h, alice.id, old, statuses[5]!);
    await favouritesFrom(h, alice, domain, statuses.slice(0, 5), GROUP_COUNT - 1);
    await favouritesFrom(h, alice, domain, [statuses[5]!], GROUP_COUNT - 2);
    await favouritesFrom(h, alice, domain, statuses.slice(6), GROUP_COUNT - 1);
    const below = await newestId(h);
    const fan = await remoteAccount(h.store, "fan");
    const heads: string[] = [];
    for (const [i, status] of statuses.entries()) {
      heads.push(await favourite(h, alice.id, fan, status));
      if (i === 14) {
        await favouritesFrom(h, alice, domain, [statuses[5]!], 1, GROUP_COUNT - 2);
      }
    }
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      const page = { limit: 80, minId: below };
      const work = await groupWork(h, alice, page, expandAccounts);
      expectWithinBudget(work);
      await expectAsLimit(h, alice, page, expandAccounts, work);
      expect(work.groups).toEqual(heads.slice(0, 5).toReversed());
    }
  }, 300_000);

  it("keeps no group whose oldest the pass did not find shown, newest first", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    // From the page's lower end G's GROUP_COUNT candidates are all hidden; on a shorter page its oldest is the shown
    // one.
    const domain = await manyAccounts(h, 2 * GROUP_COUNT);
    await muteAll(h, alice, domain);
    const statuses = await smallStatuses(h, alice, 20);
    await favouritesFrom(h, alice, domain, statuses, GROUP_COUNT - 1);
    const [fan, other] = [await remoteAccount(h.store, "fan"), await remoteAccount(h.store, "other")];
    const heads = [await favourite(h, alice.id, fan, statuses[0]!)];
    await favouritesFrom(h, alice, domain, statuses.slice(-1), GROUP_COUNT, GROUP_COUNT - 1);
    for (const status of statuses.slice(1, -1)) {
      heads.push(await favourite(h, alice.id, fan, status));
    }
    await favourite(h, alice.id, other, statuses.at(-1)!);
    heads.push(await favourite(h, alice.id, fan, statuses.at(-1)!));
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      const work = await groupWork(h, alice, { limit: 20 }, expandAccounts);
      expectWithinBudget(work);
      expect(work.visited.at(-1)).toBe(work.visited[0]);
      expect(work.groups).toEqual([heads.at(-1)]);
      await expectAsLimit(h, alice, { limit: 20 }, expandAccounts, work);
    }
  }, 300_000);

  it("walks every group once by its Link when the budget cuts its pages, in both directions", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const { heads, below } = await headedGroups(h, alice, 80, GROUP_COUNT - 1, true);
    const kept = admissible(GROUP_COUNT + 1);
    await sql(
      h.store,
      "INSERT INTO markers (account_id, timeline, last_read_id, updated_at) VALUES (?, 'notifications', ?, ?)",
      alice.id,
      below,
      new Date(NOW).toISOString(),
    );
    const unread = await answer<{ count: number }>(h, "/api/v2/notifications/unread_count", alice.token);
    const marked = await markers(h, alice);
    const ids = (body: Grouped) => body.notification_groups.map((group) => String(group.most_recent_notification_id));
    const path = "/api/v2/notifications?limit=80";
    const older = await walkPages<Grouped>(h, path, "next", alice.token, ids, 20);
    expect(older.ids).toEqual(heads.toReversed());
    expect(older.pages[0]).toMatchObject({ shown: heads.slice(-kept).toReversed(), cursor: heads.at(-kept) });
    const newer = await walkPages<Grouped>(h, `${path}&min_id=${below}`, "prev", alice.token, ids, 20);
    expect(newer.ids).toEqual(heads);
    expect(newer.pages[0]).toMatchObject({ shown: heads.slice(0, kept).toReversed(), cursor: heads[kept - 1] });
    // The unread count is of every group above the marker, not of a page.
    expect(unread.body.count).toBe(heads.length);
    expect(await answer(h, "/api/v2/notifications/unread_count", alice.token)).toMatchObject({ body: unread.body });
    expect(await markers(h, alice)).toEqual(marked);
  }, 300_000);

  it("charges the passes a byte cut repeats to the same budget", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    const domain = await manyAccounts(h, 2 * GROUP_COUNT);
    // The measured worst case's shape, scaled: eight of ten groups of about 0.95 MB fit an answer.
    const statuses: string[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push(await bigStatus(h, alice.id, NOW - (20 - i) * 60_000, {}, STATUS_PAGE_SHARE));
    }
    await favouritesFrom(h, alice, domain, statuses, GROUP_COUNT);
    const below = await newestId(h);
    const heads: string[] = [];
    for (const status of statuses) {
      heads.push(await favourite(h, alice.id, fan, status));
    }
    await favouritesFrom(h, alice, domain, statuses, GROUP_COUNT, GROUP_COUNT);
    const second = `favourite-${statuses[1]}-1`;
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      const page = { limit: heads.length, minId: below };
      const work = await groupWork(h, alice, page, expandAccounts);
      expectWithinBudget(work);
      expect(work.visited.slice(0, 9)).toEqual(statuses.slice(0, 9).map((status) => `favourite-${status}-1`));
      expect(work.visited.filter((key) => key === second)).toHaveLength(2);
      expect(work.groups).toEqual(heads.slice(0, work.groups.length).toReversed());
      expect(work.groups.length).toBeLessThan(8);
      await expectAsLimit(h, alice, page, expandAccounts, work);
    }
  }, 300_000);

  it("visits at most GROUP_ADMISSION_VISITS groups in its passes", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const fan = await remoteAccount(h.store, "fan");
    // About fifty of sixty fit an answer, so two passes would visit about a hundred groups.
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) {
      ids.push(await favourite(h, alice.id, fan, await bigStatus(h, alice.id, NOW - (100 - i) * 60_000, {}, 6)));
    }
    for (const expandAccounts of ["full", "partial_avatars"] as const) {
      const work = await groupWork(h, alice, { limit: 80 }, expandAccounts);
      expectWithinBudget(work);
      expect(work.visits).toBe(GROUP_ADMISSION_VISITS);
      expect(work.groups).toEqual(ids.slice(-work.groups.length).toReversed());
      await expectAsLimit(h, alice, { limit: 80 }, expandAccounts, work);
    }
  }, 300_000);

  it("finds a group's oldest as one window of GROUP_COUNT candidates does, across its windows and at large ids", async () => {
    const h = await community(["alice"]);
    const { alice } = h.users;
    const domain = await manyAccounts(h, GROUP_COUNT);
    await muteAll(h, alice, domain);
    const [z, older, newer] = [
      await remoteAccount(h.store, "z"),
      await remoteAccount(h.store, "older"),
      await remoteAccount(h.store, "newer"),
    ];
    // G's older shown favourite stands as its oldest only if it is among the GROUP_COUNT candidates from Z up.
    const oldestAfter = async (run: number) => {
      await favourite(h, alice.id, z, await seedStatus(h.store, { accountId: alice.id, visibility: "public" }));
      const [status] = await smallStatuses(h, alice, 1);
      await favouritesFrom(h, alice, domain, [status!], run);
      const a = await favourite(h, alice.id, older, status!);
      const b = await favourite(h, alice.id, newer, status!);
      const page = await answer<Grouped>(h, `/api/v2/notifications?limit=2&max_id=${BigInt(b) + 1n}`, alice.token);
      const group = page.body.notification_groups.find((each) => each.group_key === `favourite-${status}-1`);
      return [run, group?.page_min_id, run < GROUP_COUNT ? a : b];
    };
    const runs = [0, 7, 8, 9, 15, 16, 17, 31, 32, 33, GROUP_COUNT - 1, GROUP_COUNT];
    for (const run of runs) {
      const [, found, expected] = await oldestAfter(run);
      expect([run, found]).toEqual([run, expected]);
    }
    // Ids past 2^53, which a double would round.
    await sql(
      h.store,
      `INSERT INTO notifications (id, account_id, type, from_account_id, created_at)
			VALUES (CAST(? AS INTEGER), ?, 'follow', ?, ?)`,
      "9007199254740993",
      alice.id,
      z,
      new Date(NOW).toISOString(),
    );
    for (const run of [8, GROUP_COUNT - 1, GROUP_COUNT]) {
      const [, found, expected] = await oldestAfter(run);
      expect(BigInt(String(expected))).toBeGreaterThan(9_007_199_254_740_993n);
      expect([run, found]).toEqual([run, expected]);
    }
  }, 300_000);
});

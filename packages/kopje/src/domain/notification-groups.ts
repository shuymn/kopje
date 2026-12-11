import type { Db } from "../db/sql";
import type { AccountWarning } from "./account-warnings";
import {
  type Account,
  accountsOf,
  admitAccounts,
  type Page,
  type PageQuery,
  type PartialAccount,
  partialAccountsOf,
  presentFor,
  type PresentInput,
} from "./accounts";
import { adminAccountIdOnce } from "./admin-authority";
import { admittedPage, ARRAY_ANSWER_BYTES, firstUses, jsonBytes, STATUS_ANSWER_BYTES } from "./answer-budget";
import { statusReads } from "./audience";
import { type UserContext, userReadOperation, userWriteOperation } from "./auth";
import { type Collection, type DomainOf, domainReader, notifiedCollection } from "./collection-presenter";
import { isIntegerKey } from "./ids";
import { fallbackSet, type NotificationFallback, notificationFallback } from "./notification-fallback";
import {
  COLLECTION_TYPES,
  GROUPABLE_TYPES,
  NOTIFICATION_COLUMNS,
  removeNotifications,
  type Scope,
  type ShownColumns,
  shownWindow,
  warningOf,
} from "./notifications";
import { presentReport, type Report } from "./report-presenter";
import { LARGE_ITEM_CHUNKS, presentation, type Status, statusStream } from "./status-presenter";
import { readWindow, windowOf, windowPage } from "./windows";

// Grouped notifications (Mastodon 4.5's API v2: Api::V2::NotificationsController, Notifications::AccountsController,
// NotificationGroup and Notification::Groups) and the unread counts of both versions. Every read goes through R15, so
// a group counts, samples and pages only what v1 would show now. Mastodon reads each group up to the page's upper end
// (NotificationGroup.load_groups_data); Kopje within GROUP_WALK, GROUP_COUNT and GROUP_ADMISSION_CANDIDATES (RES-7).

// Api::V2::NotificationsController's DEFAULT_ and MAX_NOTIFICATIONS_COUNT_LIMIT, which v1 shares.
export const DEFAULT_UNREAD_LIMIT = 100;
export const MAX_UNREAD_LIMIT = 1_000;

// NotificationGroup::SAMPLE_ACCOUNTS_SIZE.
const SAMPLE_ACCOUNTS = 8;

export const GROUP_WALK = 2_000;

export const GROUP_COUNT = 400;

// RES-7.
export const GROUP_ADMISSION_CANDIDATES = 6_400;
export const GROUP_ADMISSION_VISITS = 80;

export const VISIT_CANDIDATES = 2 * GROUP_COUNT;

const OLDEST_WINDOW = 8;

type GroupWork = { candidates: number; visits: number };

// A group whose newest GROUP_DISCOVERY are all hidden is not found (404), whatever a page of the list shows.
const GROUP_DISCOVERY = 20_000;

// REST::NotificationGroupSerializer#status_type?.
const STATUS_TYPES = new Set(["favourite", "reblog", "status", "mention", "poll", "update", "quote", "quoted_update"]);

// REST::NotificationGroupSerializer; most_recent_notification_id is a number, as Mastodon renders it.
type NotificationGroup = {
  group_key: string;
  notifications_count: number;
  type: string;
  most_recent_notification_id: number;
  page_min_id?: string;
  page_max_id?: string;
  latest_page_notification_at?: string;
  fallback?: NotificationFallback;
  sample_account_ids: string[];
  status_id?: string | null;
  report?: Report;
  moderation_warning?: AccountWarning;
  collection?: Collection;
};

// REST::DedupNotificationGroupSerializer: partial_accounts only with expand_accounts=partial_avatars.
export type GroupedNotifications = {
  accounts: Account[];
  partial_accounts?: PartialAccount[];
  statuses: Status[];
  notification_groups: NotificationGroup[];
};

type ExpandAccounts = "full" | "partial_avatars";

function shownNotifications(
  db: Db,
  viewer: UserContext,
  scope: Scope,
  where: string,
  tail: string,
  ...params: (string | number | null)[]
) {
  const read = statusReads(viewer, { viewer: "?1", now: "?2" });
  return read.notifications<ShownColumns>(
    db,
    { ...scope, where, tail, columns: NOTIFICATION_COLUMNS, admin: adminAccountIdOnce(db) },
    viewer.accountId,
    viewer.now,
    ...params,
  );
}

type Shown = ReturnType<typeof shownNotifications>[number];

type Found = { key: string; first: Shown };

type WalkInput = {
  ascending: boolean;
  // CAST to an integer, as Mastodon's to_i.
  maxId: string | null;
  minId: string | null;
  types: string[];
  excludeTypes: string[];
  groupedTypes: string[] | null;
  includeFiltered: boolean;
  limit: number;
};

type Walk = {
  groups: Found[];
  full: boolean;
  cut: boolean;
  last: string | null;
};

// Notification::Groups#paginate_groups' group_key_sql.
function groupOf(row: Shown, grouped: readonly string[]): string {
  return row.group_key !== null && grouped.includes(row.type) ? row.group_key : `ungrouped-${row.id}`;
}

function groupedOf(groupedTypes: string[] | null): readonly string[] {
  return groupedTypes === null ? GROUPABLE_TYPES : GROUPABLE_TYPES.filter((type) => groupedTypes.includes(type));
}

function walkGroups(db: Db, viewer: UserContext, input: WalkInput): Walk {
  const grouped = groupedOf(input.groupedTypes);
  const groups = new Map<string, Found>();
  let { maxId, minId } = input;
  let read = 0;
  let last: string | null = null;
  while (input.limit > 0) {
    const chunk = Math.min(Math.max(input.limit, read), GROUP_WALK - read);
    const { rows, candidates } = shownWindow(
      db,
      viewer,
      { includeFiltered: input.includeFiltered, range: { max: "?3", min: "?4" } },
      `(?5 IS NULL OR n.type IN (SELECT value FROM json_each(?5)))
			AND n.type NOT IN (SELECT value FROM json_each(?6))`,
      `ORDER BY n.id ${input.ascending ? "ASC" : "DESC"} LIMIT ?7`,
      maxId,
      minId,
      input.types.length === 0 ? null : JSON.stringify(input.types),
      JSON.stringify(input.excludeTypes),
      chunk,
    );
    const shown = new Map(rows.map((row) => [row.id, row]));
    for (const id of candidates) {
      read += 1;
      last = id;
      const row = shown.get(id);
      const key = row === undefined ? undefined : groupOf(row, grouped);
      if (row === undefined || key === undefined || groups.has(key)) {
        continue;
      }
      groups.set(key, { key, first: row });
      if (groups.size === input.limit) {
        return { groups: [...groups.values()], full: true, cut: false, last };
      }
    }
    if (candidates.length < chunk) {
      break;
    }
    if (read >= GROUP_WALK) {
      return { groups: [...groups.values()], full: false, cut: true, last };
    }
    if (input.ascending) {
      minId = last;
    } else {
      maxId = last;
    }
  }
  return { groups: [...groups.values()], full: false, cut: false, last };
}

// NotificationGroup.load_groups_data's pagination_range, both inclusive.
type Range = { lower: string | null; upper: string | null };

function membersOf(
  db: Db,
  viewer: UserContext,
  group: Found,
  upper: string | null,
  meter: Meter,
): { rows: Shown[]; newestCandidate: string | null } | undefined {
  if (group.key.startsWith("ungrouped-")) {
    return { rows: [group.first], newestCandidate: null };
  }
  if (!charge(meter, GROUP_COUNT)) {
    return undefined;
  }
  const { rows, candidates } = shownWindow(
    db,
    viewer,
    { includeFiltered: false, range: { max: "CAST(?4 AS INTEGER) + 1", min: "NULL" }, group: "?3" },
    "",
    "ORDER BY n.id DESC LIMIT ?5",
    group.key,
    upper,
    GROUP_COUNT,
  );
  meter.work.candidates += candidates.length;
  const newestCandidate = candidates[0] ?? null;
  // One slot is kept for the walk's own find, which the rule already passed: a group whose newest are hidden keeps it.
  if (rows.some((row) => row.id === group.first.id)) {
    return { rows, newestCandidate };
  }
  const byId = (a: Shown, b: Shown) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0);
  return { rows: [...rows.slice(0, GROUP_COUNT - 1), group.first].toSorted(byId), newestCandidate };
}

// load_groups_data's min_id, among GROUP_COUNT candidates.
function oldestOf(
  db: Db,
  viewer: UserContext,
  group: Found,
  lower: string | null,
  meter: Meter,
): { id: string; found: boolean } | undefined {
  if (group.key.startsWith("ungrouped-")) {
    return { id: group.first.id, found: true };
  }
  let after: string | null = null;
  for (let read = 0; read < GROUP_COUNT;) {
    const window = Math.min(Math.max(OLDEST_WINDOW, read), GROUP_COUNT - read);
    if (!charge(meter, window)) {
      return undefined;
    }
    const { rows, candidates } = shownWindow(
      db,
      viewer,
      {
        includeFiltered: false,
        range: { max: "NULL", min: "coalesce(?5, CAST(?4 AS INTEGER) - 1)" },
        group: "?3",
      },
      "",
      "ORDER BY n.id ASC LIMIT ?6",
      group.key,
      lower,
      after,
      window,
    );
    meter.work.candidates += candidates.length;
    if (rows[0] !== undefined) {
      return { id: rows[0].id, found: true };
    }
    if (candidates.length < window) {
      break;
    }
    read += window;
    after = candidates.at(-1) ?? null;
  }
  return { id: group.first.id, found: false };
}

type Limits = { candidates: number; visits: number };

type Meter = { work: GroupWork; limits: Limits };

function charge(meter: Meter, most: number): boolean {
  return meter.work.candidates + most <= meter.limits.candidates;
}

function noWork(): GroupWork {
  return { candidates: 0, visits: 0 };
}

const PASS_LIMITS: Limits = { candidates: GROUP_ADMISSION_CANDIDATES, visits: GROUP_ADMISSION_VISITS };
const FALLBACK_LIMITS: Limits = {
  candidates: GROUP_ADMISSION_CANDIDATES + VISIT_CANDIDATES,
  visits: GROUP_ADMISSION_VISITS + 1,
};

type PresentedGroup = {
  group: NotificationGroup;
  samples: string[];
  status: Status | undefined;
  index: number;
  whole: ReadonlyMap<string, Account>;
  added: readonly (readonly [string, { account: PartialAccount; bytes: number }])[];
  newestCandidate: string | null;
  oldestFound: boolean;
};

type AdmittedGroups = {
  groups: PresentedGroup[];
  consumed: number;
  leading: number;
  cut: boolean;
  exhausted: boolean;
  accounts: Map<string, Account>;
  partial: Map<string, { account: PartialAccount; bytes: number }>;
  statuses: Map<string, Status>;
};

function emptyAnswer(expandAccounts: ExpandAccounts): GroupedNotifications {
  return expandAccounts === "full"
    ? { accounts: [], statuses: [], notification_groups: [] }
    : { accounts: [], partial_accounts: [], statuses: [], notification_groups: [] };
}

// NotificationGroup.from_notifications and GroupedNotificationsPresenter, admitted (RES-3) in discovery order. A group
// the presenter cannot show is left out, as v1 leaves out such a notification.
function admitGroups(
  db: Db,
  viewer: UserContext,
  groups: readonly Found[],
  range: Range | null,
  statusOf: (id: string) => Status | undefined,
  options: { expandAccounts: ExpandAccounts; present: PresentInput; fallback: ReadonlySet<string>; domainOf: DomainOf },
  budget: number,
  work: GroupWork,
  limits: Limits,
): AdmittedGroups {
  const admitted: AdmittedGroups = {
    groups: [],
    consumed: 0,
    leading: 0,
    cut: false,
    exhausted: false,
    accounts: new Map(),
    partial: new Map(),
    statuses: new Map(),
  };
  const partialMode = options.expandAccounts === "partial_avatars";
  const meter = { work, limits };
  let bytes = 0;
  for (const [index, found] of groups.entries()) {
    const { key, first } = found;
    const members = work.visits < limits.visits ? membersOf(db, viewer, found, range?.upper ?? null, meter) : undefined;
    if (members === undefined) {
      admitted.exhausted = true;
      return admitted;
    }
    work.visits++;
    const { rows, newestCandidate } = members;
    const newest = rows[0];
    const sampleIds = [...new Set(rows.slice(0, SAMPLE_ACCOUNTS).map((row) => row.from_account_id))];
    const unknown = sampleIds.filter((id) => !admitted.accounts.has(id) && !admitted.partial.has(id));
    const partial = new Map<string, { account: PartialAccount; bytes: number }>();
    if (partialMode) {
      const reading = partialAccountsOf(db, unknown, options.present, SAMPLE_ACCOUNTS);
      for (const id of unknown) {
        const account = reading.next().value;
        if (account !== undefined) {
          partial.set(id, { account, bytes: jsonBytes(account) + 1 });
        }
      }
    }
    const shown = (id: string) => admitted.accounts.has(id) || admitted.partial.has(id) || partial.has(id);
    const sampled = partialMode ? sampleIds.filter(shown) : [];
    const whole = new Map<string, Account>();
    const wholeIds = partialMode
      ? sampled.slice(0, 1).filter((id) => !admitted.accounts.has(id))
      : unknown.filter((id) => !admitted.accounts.has(id));
    const presented = accountsOf(db, wholeIds, presentFor(options.present, viewer.accountId), SAMPLE_ACCOUNTS);
    for (const id of wholeIds) {
      const account = presented.next().value;
      if (account !== undefined) {
        whole.set(id, account);
      }
    }
    const samples = partialMode ? sampled : sampleIds.filter((id) => admitted.accounts.has(id) || whole.has(id));
    const status = first.status_id === null ? undefined : statusOf(first.status_id);
    const report =
      first.report_id === null
        ? undefined
        : presentReport(db, first.report_id, presentFor(options.present, viewer.accountId));
    const sample = samples[0] === undefined ? undefined : (whole.get(samples[0]) ?? admitted.accounts.get(samples[0]));
    const warning = warningOf(db, first, viewer.accountId, sample);
    const collection = COLLECTION_TYPES.has(first.type)
      ? notifiedCollection(db, first.id, viewer.accountId, options.present.origin, options.domainOf)
      : null;
    if (
      newest === undefined ||
      samples.length === 0 ||
      (first.status_id !== null && status === undefined) ||
      (first.report_id !== null && report === undefined) ||
      warning === null ||
      collection === undefined
    ) {
      admitted.consumed++;
      continue;
    }
    const oldest = range === null ? { id: "", found: true } : oldestOf(db, viewer, found, range.lower, meter);
    if (oldest === undefined) {
      admitted.exhausted = true;
      return admitted;
    }
    const fallback = options.fallback.has(first.type)
      ? notificationFallback(db, first.type, {
          accountId: samples[0]!,
          targetId: report?.target_account.id ?? null,
          origin: options.present.origin,
        })
      : undefined;
    const group: NotificationGroup = {
      group_key: key,
      notifications_count: rows.length,
      type: first.type,
      most_recent_notification_id: Number(newest.id),
      ...(range === null
        ? {}
        : {
            page_min_id: oldest.id,
            page_max_id: newest.id,
            latest_page_notification_at: newest.created_at,
          }),
      ...(fallback === undefined ? {} : { fallback }),
      sample_account_ids: samples,
      ...(STATUS_TYPES.has(first.type) ? { status_id: status?.id ?? null } : {}),
      ...(report === undefined ? {} : { report }),
      ...(warning === undefined ? {} : { moderation_warning: warning }),
      ...(collection === null ? {} : { collection }),
    };
    let size = jsonBytes(group) + 1;
    if (status !== undefined && !admitted.statuses.has(status.id)) {
      size += jsonBytes(status) + 1;
    }
    for (const account of whole.values()) {
      size += jsonBytes(account) + 1;
    }
    const promoted = [...whole.keys()].flatMap((id) => admitted.partial.get(id) ?? []);
    size -= promoted.reduce((sum, entry) => sum + entry.bytes, 0);
    const added = [...partial].filter(([id]) => !whole.has(id) && samples.includes(id));
    size += added.reduce((sum, [, entry]) => sum + entry.bytes, 0);
    if (bytes + size > budget && admitted.groups.length > 0) {
      admitted.cut = true;
      return admitted;
    }
    bytes += size;
    admitted.consumed++;
    if (admitted.groups.length === 0) {
      admitted.leading = admitted.consumed;
    }
    const presentedGroup = { group, samples, status, index, whole, added, newestCandidate, oldestFound: oldest.found };
    addGroup(admitted, presentedGroup);
  }
  return admitted;
}

function addGroup(admitted: AdmittedGroups, presented: PresentedGroup): void {
  for (const [id, account] of presented.whole) {
    admitted.accounts.set(id, account);
    admitted.partial.delete(id);
  }
  for (const [id, entry] of presented.added) {
    admitted.partial.set(id, entry);
  }
  if (presented.status !== undefined) {
    admitted.statuses.set(presented.status.id, presented.status);
  }
  admitted.groups.push(presented);
}

function answerOf(
  admitted: AdmittedGroups,
  ordered: readonly PresentedGroup[],
  expandAccounts: ExpandAccounts,
): GroupedNotifications {
  const unique = <T>(items: readonly T[]) => [...new Set(items)];
  const statuses = unique(ordered.flatMap(({ status }) => (status === undefined ? [] : [status])));
  const notification_groups = ordered.map(({ group }) => group);
  const accountsOf = (ids: readonly string[]) => ids.flatMap((id) => admitted.accounts.get(id) ?? []);
  if (expandAccounts === "full") {
    return { accounts: unique(ordered.flatMap(({ samples }) => accountsOf(samples))), statuses, notification_groups };
  }
  return {
    accounts: unique(ordered.flatMap(({ samples }) => accountsOf(samples.slice(0, 1)))),
    partial_accounts: unique(
      ordered.flatMap(({ samples }) => samples.flatMap((id) => admitted.partial.get(id) ?? [])),
    ).map((entry) => entry.account),
    statuses,
    notification_groups,
  };
}

export type ListGroupedInput = {
  page: PageQuery;
  types: string[];
  excludeTypes: string[];
  groupedTypes: string[] | null;
  includeFiltered: boolean;
  expandAccounts: ExpandAccounts;
  fallbackTypes?: string[];
  present: PresentInput;
};

// Api::V2::NotificationsController#next_path and #prev_path.
export type GroupedPage = GroupedNotifications & { next: string | null; prev: string | null };

// Api::V2::NotificationsController#load_grouped_notifications.
function pageRange(walk: Walk, ordered: readonly Found[], ascending: boolean, page: PageQuery): Range {
  const newest = ordered[0]?.first.id ?? null;
  const oldest = ordered.at(-1)?.first.id ?? null;
  if (walk.full) {
    return { lower: oldest, upper: newest };
  }
  if (ascending) {
    const below = page.maxId === undefined ? null : String(BigInt(page.maxId) - 1n);
    return { lower: oldest, upper: walk.cut ? walk.last : below };
  }
  const above = page.sinceId === undefined ? null : String(BigInt(page.sinceId) + 1n);
  return { lower: walk.cut ? walk.last : above, upper: newest };
}

// A shorter page keeps one end of the range, so only the other end's facts may change; its statuses keep the filter
// allowance of the requested page.
function provenPrefix(read: Walk, admitted: AdmittedGroups, ascending: boolean): number {
  for (let kept = admitted.groups.length; kept > 0; kept--) {
    const end = BigInt(read.groups[admitted.groups[kept - 1]!.index]!.first.id);
    const holds = admitted.groups
      .slice(0, kept)
      .every((presented) =>
        ascending
          ? presented.newestCandidate === null || BigInt(presented.newestCandidate) <= end
          : presented.oldestFound && BigInt(presented.group.page_min_id ?? "0") >= end,
      );
    if (holds) {
      return kept;
    }
  }
  return 0;
}

function replay(groups: readonly PresentedGroup[]): AdmittedGroups {
  const admitted: AdmittedGroups = {
    groups: [],
    consumed: 0,
    leading: 0,
    cut: false,
    exhausted: false,
    accounts: new Map(),
    partial: new Map(),
    statuses: new Map(),
  };
  for (const presented of groups) {
    addGroup(admitted, presented);
  }
  return admitted;
}

// Passes after the first over a byte-cut page; with the first and the fallback, four passes at most.
const MAX_READMISSIONS = 2;

// Within STATUS_ANSWER_BYTES (RES-3) and one work budget (RES-7): a page cut by bytes or work is the groups admitted,
// as if the walk had found those alone, so a group left out is found again by the next page.
export const listGroupedNotifications = userReadOperation<ListGroupedInput, GroupedPage>(
  (db, input, _viewer, viewer) => {
    const { page } = input;
    const ascending = page.minId !== undefined;
    const work = noWork();
    const walk = walkGroups(db, viewer, {
      ascending,
      maxId: page.maxId ?? null,
      minId: page.minId ?? page.sinceId ?? null,
      types: input.types,
      excludeTypes: input.excludeTypes,
      groupedTypes: input.groupedTypes,
      includeFiltered: input.includeFiltered,
      limit: page.limit,
    });
    const statusesOf = (groups: readonly Found[]) => [
      ...new Set(groups.flatMap(({ first }) => (first.status_id === null ? [] : [first.status_id]))),
    ];
    const shared = presentation(db, statusesOf(walk.groups), { ...input.present, viewer });
    const budget = STATUS_ANSWER_BYTES - jsonBytes(emptyAnswer(input.expandAccounts));
    const options = { ...input, fallback: fallbackSet(input.fallbackTypes), domainOf: domainReader(db) };
    const admit = (read: Walk, visited: readonly Found[], limits: typeof PASS_LIMITS) => {
      const statusIds = statusesOf(visited);
      return admitGroups(
        db,
        viewer,
        visited,
        pageRange(read, ascending ? read.groups.toReversed() : read.groups, ascending, page),
        // The statuses' rows in chunks of LARGE_ITEM_CHUNKS ("Heap at 8 MiB per answer" in docs/threat-model.md).
        firstUses(statusIds, statusStream(db, shared, statusIds, LARGE_ITEM_CHUNKS)),
        options,
        budget,
        work,
        limits,
      );
    };
    // pagination_max_id and pagination_since_id.
    const answer = (read: Walk, admitted: AdmittedGroups): GroupedPage => {
      const ordered = ascending ? read.groups.toReversed() : read.groups;
      const shown = ascending ? admitted.groups.toReversed() : admitted.groups;
      const newest = ordered[0]?.first.id ?? null;
      const oldest = ordered.at(-1)?.first.id ?? null;
      return {
        ...answerOf(admitted, shown, input.expandAccounts),
        next: read.cut && !ascending ? read.last : oldest,
        prev: read.cut && ascending ? read.last : newest,
      };
    };
    let leading: number | undefined;
    let read = walk;
    for (let round = 0; ; round++) {
      const admitted = admit(read, read.groups, PASS_LIMITS);
      if (admitted.groups.length > 0) {
        leading = admitted.leading;
      }
      if (!admitted.cut && !admitted.exhausted) {
        return answer(read, admitted);
      }
      if (admitted.cut && round < MAX_READMISSIONS) {
        const groups = read.groups.slice(0, admitted.consumed);
        read = { groups, full: true, cut: false, last: groups.at(-1)?.first.id ?? null };
        continue;
      }
      if (admitted.exhausted) {
        const kept = provenPrefix(read, admitted, ascending);
        if (kept > 0) {
          const groups = read.groups.slice(0, admitted.groups[kept - 1]!.index + 1);
          const final = { groups, full: true, cut: false, last: groups.at(-1)!.first.id };
          return answer(final, replay(admitted.groups.slice(0, kept)));
        }
      }
      const groups = read.groups.slice(0, leading ?? admitted.consumed + 1);
      const last = groups.at(-1);
      if (last === undefined) {
        throw new Error("a fallback without a group");
      }
      const final =
        groups.length === read.groups.length ? read : { groups, full: true, cut: false, last: last.first.id };
      return answer(final, admit(final, [last], FALLBACK_LIMITS));
    }
  },
);

// Notification.by_group_key; a filtered notification has no group, so only its `ungrouped-` key names it.
function firstOfGroup(db: Db, viewer: UserContext, groupKey: string): Shown | undefined {
  if (groupKey.startsWith("ungrouped-")) {
    const id = groupKey.slice("ungrouped-".length);
    return isIntegerKey(id)
      ? shownNotifications(db, viewer, { includeFiltered: true }, "n.id = CAST(?3 AS INTEGER)", "", id)[0]
      : undefined;
  }
  let max: string | null = null;
  for (let read = 0; read < GROUP_DISCOVERY;) {
    const chunk = Math.min(GROUP_WALK, GROUP_DISCOVERY - read);
    const { rows, candidates } = shownWindow(
      db,
      viewer,
      { includeFiltered: false, range: { max: "?4", min: "NULL" }, group: "?3" },
      "",
      "ORDER BY n.id DESC LIMIT ?5",
      groupKey,
      max,
      chunk,
    );
    if (rows[0] !== undefined) {
      return rows[0];
    }
    if (candidates.length < chunk) {
      return undefined;
    }
    read += candidates.length;
    max = candidates.at(-1) ?? null;
  }
  return undefined;
}

export const getNotificationGroup = userReadOperation<
  { groupKey: string; present: PresentInput; fallbackTypes?: string[] },
  GroupedNotifications | null
>((db, { groupKey, present, fallbackTypes }, _viewer, viewer) => {
  const first = firstOfGroup(db, viewer, groupKey);
  if (first === undefined) {
    return null;
  }
  // One group, a unit (RES-3, "Maxima of presented units").
  const found = { key: groupOf(first, GROUPABLE_TYPES), first };
  const status = first.status_id === null ? [] : [first.status_id];
  // Rendered without relationships, so a boost shows its original's flags.
  const shared = presentation(db, status, { ...present, viewer, proper: true });
  const statusOf = firstUses(status, statusStream(db, shared, status));
  const options = {
    expandAccounts: "full",
    present,
    fallback: fallbackSet(fallbackTypes),
    domainOf: domainReader(db),
  } as const;
  const unlimited = { candidates: Infinity, visits: Infinity };
  const admitted = admitGroups(db, viewer, [found], null, statusOf, options, Infinity, noWork(), unlimited);
  return answerOf(admitted, admitted.groups, "full");
});

// Notifications::AccountsController reads no min_id and no `ungrouped-` key.
export const notificationGroupAccounts = userReadOperation<
  { groupKey: string; page: PageQuery; present: PresentInput },
  Page<Account>
>((db, { groupKey, page, present }, _viewer, viewer) => {
  const size = readWindow(page.limit);
  // A group's notifications are never filtered (a filtered notification has no group).
  const { rows, candidates } = shownWindow(
    db,
    viewer,
    { includeFiltered: false, range: { max: "?4", min: "?5" }, group: "?3" },
    "",
    "ORDER BY n.id DESC LIMIT ?6",
    groupKey,
    page.maxId ?? null,
    page.sinceId ?? null,
    size,
  );
  const shown = windowPage(windowOf(candidates, size), rows, (row) => row.id, page.limit, false);
  return admittedPage(
    shown,
    false,
    (row) => row.id,
    (traversal) =>
      admitAccounts(
        db,
        traversal.map((row) => row.from_account_id),
        presentFor(present, viewer.accountId),
        ARRAY_ANSWER_BYTES,
        true,
      ),
  );
});

// Mastodon's destroy_all of by_group_key.
export const dismissNotificationGroup = userWriteOperation<{ groupKey: string }, null>(
  (db, { groupKey }, { accountId, now }) => {
    if (groupKey.startsWith("ungrouped-")) {
      const id = groupKey.slice("ungrouped-".length);
      if (isIntegerKey(id)) {
        db.run("DELETE FROM notifications WHERE account_id = ? AND id = CAST(? AS INTEGER)", accountId, id);
      }
      return null;
    }
    removeNotifications(db, accountId, groupKey, now);
    return null;
  },
);

function notificationsMarker(db: Db, accountId: string): string | null {
  return (
    db.first<{ last_read_id: string }>(
      "SELECT last_read_id FROM markers WHERE account_id = ? AND timeline = 'notifications'",
      accountId,
    )?.last_read_id ?? null
  );
}

export type UnreadCountInput = {
  limit: number;
  types: string[];
  excludeTypes: string[];
  // v1 only: the sender (account_id).
  accountId: string | null;
  // v2 only: grouped_types[] (null: none sent).
  groupedTypes: string[] | null;
  // include_filtered; in v1, a sender (account_id) shows filtered ones too (Notification.browserable).
  includeFiltered: boolean;
};

export const unreadCount = userReadOperation<UnreadCountInput, { count: number }>((db, input, _viewer, viewer) => {
  if (input.limit === 0) {
    return { count: 0 };
  }
  let shown = 0;
  let read = 0;
  let min = notificationsMarker(db, viewer.accountId);
  while (shown < input.limit && read < GROUP_WALK) {
    const chunk = Math.min(Math.max(input.limit, read), GROUP_WALK - read);
    const { rows, candidates } = shownWindow(
      db,
      viewer,
      { includeFiltered: input.includeFiltered || input.accountId !== null, range: { max: "NULL", min: "?3" } },
      `(?4 IS NULL OR n.type IN (SELECT value FROM json_each(?4)))
			AND n.type NOT IN (SELECT value FROM json_each(?5))
			AND (?6 IS NULL OR n.from_account_id = ?6)`,
      "ORDER BY n.id ASC LIMIT ?7",
      min,
      input.types.length === 0 ? null : JSON.stringify(input.types),
      JSON.stringify(input.excludeTypes),
      input.accountId,
      chunk,
    );
    shown += rows.length;
    read += candidates.length;
    min = candidates.at(-1) ?? min;
    if (candidates.length < chunk) {
      break;
    }
  }
  return { count: Math.min(shown, input.limit) };
});

export const unreadGroupCount = userReadOperation<UnreadCountInput, { count: number }>((db, input, _viewer, viewer) => {
  const walk = walkGroups(db, viewer, {
    ascending: true,
    maxId: null,
    minId: notificationsMarker(db, viewer.accountId),
    types: input.types,
    excludeTypes: input.excludeTypes,
    groupedTypes: input.groupedTypes,
    includeFiltered: input.includeFiltered,
    limit: input.limit,
  });
  return { count: walk.groups.length };
});
